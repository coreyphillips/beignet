/**
 * BOLT Node API: Types and configuration.
 *
 * Defines the interfaces and enums for the LightningNode orchestrator,
 * including node config, payment tracking, invoice creation, and
 * channel/node info queries.
 */

import type { IRoutingHintHop, Network } from '../invoice/types';
import type { IBolt12Invoice } from '../offer/types';
import type { IChannelConfig, ChannelState } from '../channel/types';
import type { IConversionStatus } from '../channel/asset-opening-provider';
import type { IFinalCloseOutput } from '../channel/final-closes';
import type { IFinalExitWait } from '../channel/final-exit-waits';
import type { ISpliceWait } from '../channel/splice-look';
import type {
	IAuxiliaryChannelConfig,
	IAuxiliaryPayment,
	IClaimCoins
} from '../channel/auxiliary-funding';
import type { ChannelErrorCode } from '../channel/channel-actions';
import { CodedError } from '../../utils/errors';
import type { IChannelBasepoints } from '../keys/derivation';
import type {
	IRoute,
	INodeAddress,
	IChannelUpdateMessage
} from '../gossip/types';
import type { FeatureFlags } from '../features/flags';
import type { IStorageBackend, IInvoiceInfo } from '../storage/types';
import type { IChainBackend } from '../chain/chain-watcher';
import type { IFeeEstimate } from '../chain/types';
import type { ILogger } from '../../logger';
import type { IPerChannelKeys } from '../channel/channel-manager';
import type { SignerFactory } from '../keys/signer';
import type { WebSocketConstructor } from '../transport/websocket';
import type {
	LearnedAddressDials,
	Socks5ProxyScope
} from '../transport/peer-manager';
import type { GuardianStartupGate } from '../recovery/startup-gate';
import type { DurabilityBarrier } from '../recovery/durability-barrier';
import type { IGuardianHostConfig } from '../recovery/guardian-host';
import type { RecoveryDurability } from '../recovery/types';
import type { GuardianDescriptor } from '../recovery/capsule';
import type {
	ISwapChainSource,
	ISwapConfirmationPolicy,
	ISwapExposurePolicy
} from '../swaps';
import type { IFforSettlePolicy } from '../ffor/types';
import type { IFforWitnessConfig } from '../ffor/witness-service';
import type { IFforIssuerConfig } from '../ffor/issuer-service';
import type { IIrohConfig } from '../transport/iroh';
import type { IPorchConfig } from '../transport/porch-host';
import type { IPayAllBudget, PaymentStatus } from './payment-types';

export type { IInvoiceInfo };

export * from './payment-types';

export interface IResourceConfig {
	/** Maximum completed/failed payments to retain (default 10_000) */
	maxCompletedPayments?: number;
	/** TTL for completed payments in ms (default 86_400_000 = 24h) */
	completedPaymentTtlMs?: number;
	/** Cleanup interval in ms (default 60_000 = 1 min) */
	cleanupIntervalMs?: number;
}

export interface IFeeEstimator {
	/** Estimate fee in sat/vByte for a given confirmation target. Returns -1 if unavailable. */
	estimateFee(targetBlocks: number): Promise<number>;
	/**
	 * The estimate that the estimator holds now, without asking anyone, or null
	 * when it has had none. Private final channels under mainnet's rules take
	 * their feerates from here, and an estimator without it counts as none.
	 */
	lastEstimate?(targetBlocks: number): IFeeEstimate | null;
}

/** Ceiling for estimator-supplied feerates fed into LN operations (sat/vB).
 *  A buggy or unit-confused estimator (e.g. one returning sat/kvB or a
 *  BTC-denominated value) must not translate into absurd commitment feerates
 *  or funding/sweep fees; 5000 sat/vB comfortably exceeds any observed
 *  mempool peak. */
export const MAX_FEE_RATE_SAT_PER_VBYTE = 5000;

/**
 * Sanity-clamp an IFeeEstimator result before it feeds LN operations: cap at
 * MAX_FEE_RATE_SAT_PER_VBYTE and floor positive sub-1 values to 1 sat/vB.
 * Non-positive / non-finite values pass through unchanged; they are the
 * estimator's "unavailable" signal and every caller has its own fallback.
 * `onClamp` fires only when the value was actually adjusted.
 */
export function clampFeeRateSatPerVbyte(
	satPerVbyte: number,
	onClamp?: (original: number, clamped: number) => void
): number {
	if (Number.isNaN(satPerVbyte) || satPerVbyte <= 0) return satPerVbyte;
	let clamped = satPerVbyte;
	if (clamped > MAX_FEE_RATE_SAT_PER_VBYTE) {
		clamped = MAX_FEE_RATE_SAT_PER_VBYTE;
	}
	if (clamped < 1) {
		clamped = 1;
	}
	if (clamped !== satPerVbyte && onClamp) {
		onClamp(satPerVbyte, clamped);
	}
	return clamped;
}

/**
 * Restriction on which wallet coins a selection may use (issue #572).
 *
 * `utxos` names outpoints (txid in display byte order, as listUtxos reports)
 * that MUST all be contributed: a named outpoint that is missing, frozen or
 * otherwise unspendable makes the selection throw naming it, never silently
 * skip it. When the named coins fall short of amount + fee, `allowTopUp`
 * permits completing the selection from the remaining spendable coins;
 * without it the selection throws the normal insufficient-funds error.
 * Omitted entirely, the selection is unrestricted (existing behavior).
 */
export interface IUtxoSelectionOpts {
	utxos?: Array<{ txid: string; vout: number }>;
	allowTopUp?: boolean;
}

/** Limits new fee coins and identifies original pledged inputs for a replacement. */
export interface IFeeBumpSelectionOpts {
	/** Keep every HTLC output fixed and burn only bounded prepared wallet inputs. */
	fixedOutputs?: boolean;
	/** Stable channel and original HTLC outpoint identity across replacements. */
	feeActionId?: string;
	/** Optional stricter fixed-output action cap, also retained across retries. */
	maxFeeSatoshis?: bigint;
	excludeTxids?: readonly string[];
	confirmedOnly?: boolean;
	/** The height of the chain as the caller knows it: the clock a split that does not confirm is replaced by. */
	blockHeight?: number;
	/** The height by which the spend has to be confirmed, when it has one. */
	deadlineHeight?: number;
	replacementInputs?: readonly {
		txid: string;
		vout: number;
		sequence: number;
	}[];
	/**
	 * The id of the transaction whose fee inputs `replacementInputs` names.
	 * A named input that the wallet no longer lists is kept only while the
	 * wallet's server knows that transaction: one that was refused, or never
	 * sent, spends nothing, so the input went elsewhere and leaves the
	 * action.
	 */
	replacedTxid?: string;
	/**
	 * #2187 Step 6c3: the kept sponsor coins of the private splice profile
	 * (Step 6c1). 'first' takes the smallest kept coin that pays alone, else
	 * the fewest kept coins that pay together, the first such run in
	 * ascending order of value (Step 6c4), else
	 * selects as without it; 'never' takes no kept coin. Without it a fee bump
	 * takes the kept coins after the free ones.
	 */
	sponsorCoins?: 'first' | 'never';
}

/**
 * What the funding provider keeps for the chain spends of the private
 * splice profile's channels (#2187 Step 6c1, section 3.1).
 */
export interface ISponsorCoinRule {
	/** The outpoints the claims hold (`txid:vout`), frozen until their HTLC output is spent 6 deep. */
	held: ReadonlySet<string>;
	/** How many coins to keep for the spends with a deadline. */
	spends: number;
	/** The smallest coin kept or counted. */
	coinSatoshis: bigint;
	/**
	 * What the host wants kept for payments to come, the coins for `spends`
	 * among them. There for a host with `claimCoins`, also where it names none.
	 */
	toCome?: IClaimCoins;
	/**
	 * Under mainnet's rules, the coins of what the node may still send for others.
	 * They stay pledged where a hold of its transactions on the chain ends.
	 */
	owed?: () => ReadonlySet<string>;
}

/**
 * The fee wallet's readiness for the chain spends of the private splice
 * profile's channels (#2187 Step 6c1, section 1.1).
 */
export interface IFinalSponsorStatus {
	/** The coins the spends with a deadline may still take. */
	needed: number;
	/** The coins of at least `coinSatoshis` the wallet lists that no other spend holds. */
	ready: number;
	/** `max(0, needed - ready)`. */
	shortfall: number;
	/** The size of one coin at `ratePerVbyte`. */
	coinSatoshis: bigint;
	/** The rate the claims are signed at, sat/vB. */
	ratePerVbyte: number;
}

export interface IFundingProvider {
	resolveFinalSpliceInputs?(
		request: import('../channel/final-splice-session').ISpliceSignatureRequest
	): Promise<
		import('../storage/final-opening-funding').FinalFundingWitnessSigner
	>;

	/** Recover the wallet signer for this exact final opening, including its original change and prevouts. */
	resolveFinalOpeningInputs?(
		candidate: import('../storage/final-opening-candidate').IFinalOpeningCandidate,
		terms?: import('../channel/final-opening-commitment').IFinalOpeningTerms
	): Promise<
		import('../storage/final-opening-funding').FinalFundingWitnessSigner
	>;

	/**
	 * Retire one fee action only after irrevocable resolution. With the
	 * transaction that settled it named, the action is charged the fee coins
	 * that transaction spent; without one it is charged its whole cap.
	 */
	retireFixedOutputFeeAction?(
		feeActionId: string,
		resolution?: import('../wallet/fixed-output-fees').IFixedOutputFeeResolution
	): Promise<void>;
	/** Exact canonical native HTLC actions retained for this channel, including abandoned sources. */
	getFixedOutputFeeActionIds?(channelId: Buffer): readonly string[];
	/**
	 * Hand the free fee coins of the fee pool back to the wallet. Called only
	 * once no asset channel is open or opening and none has anything left to
	 * resolve; the pool keeps them while any of its fee actions is open, and
	 * makes a split of its own when asked again. Resolves to whether anything
	 * was handed back.
	 */
	releaseFixedOutputFeeCoins?(): Promise<boolean>;
	/**
	 * Prepare fee coins ahead of any claim: up to `request.coins` free fee
	 * coins of at least `request.coinSatoshis` each, by a split of the
	 * wallet's own when fewer are there. Resolves to what it did, or why it
	 * made no split; undefined when no fee policy is configured.
	 */
	prepareFixedOutputFees?(
		request: import('../wallet/fixed-output-fees').IFixedOutputFeePreparationRequest
	): Promise<
		import('../wallet/fixed-output-fees').IFixedOutputFeePreparation | undefined
	>;
	/** The lifetime budget for fixed-output fees; undefined when none is configured. */
	getFixedOutputFeeBudget?():
		| import('../wallet/fixed-output-fees').IFixedOutputFeeBudget
		| undefined;
	/**
	 * What the fee coin pool holds and can do, and whether a split for a fee
	 * coin of `forFeeSatoshis` could be made now. Reads only. Undefined when
	 * no fee policy is configured.
	 */
	getFixedOutputFeeStatus?(
		forFeeSatoshis?: bigint
	): import('../wallet/fixed-output-fees').IFixedOutputFeeStatus | undefined;
	/**
	 * Build (but do not broadcast) the channel funding transaction.
	 * @param max When true, sweep the whole balance into the funding output (no
	 *   change). The caller must have committed funding_satoshis equal to the swept
	 *   amount; the provider verifies the output matches.
	 */
	buildFundingTransaction(
		address: string,
		amountSats: bigint,
		satsPerByte?: number,
		max?: boolean
	): Promise<{ txHex: string; txid: Buffer; outputIndex: number }>;

	broadcastTransaction(txHex: string): Promise<string>;

	/**
	 * Renew the input pledges of a transaction we are still obligated to
	 * broadcast (optional).
	 *
	 * A funding (or splice) transaction is retained and retried until it
	 * CONFIRMS, which can outlast the pledge that reserved its inputs: the
	 * provider frees a pledge on a timeout, and again when the wallet stops
	 * listing the coin, so a mempool eviction hands the inputs back unspent AND
	 * unfrozen. Either way a later funding or an ordinary wallet send can
	 * double-spend the transaction we still owe the network. The node calls this
	 * once per block and once at startup for every retained transaction, so a
	 * pledge lives exactly as long as the obligation it protects; when the
	 * obligation retires the calls stop and the pledge ages out as usual.
	 *
	 * Implementations must be idempotent and must not throw for coins the wallet
	 * no longer holds (the transaction's own confirmed or in-mempool spend).
	 */
	pledgeTransactionInputs?(txHex: string): Promise<void>;
	/** Renew locally owned inputs assigned to durable final opening candidates. */
	renewFinalOpeningPledges?(): Promise<void>;
	/**
	 * Let go of the coins that a talk about an opening or a splice had chosen
	 * when an earlier run ended in the middle of it (optional, issue #2431).
	 * The node asks once a run, behind the renewals of a block: only pledges of
	 * an earlier run that nothing pledged again or names are released. `owed`
	 * gives the coins (`txid:vout`) of what the node may still send. False asks
	 * to be called again at the next block.
	 */
	releaseUnfinishedPledges?(owed: () => ReadonlySet<string>): Promise<boolean>;
	/**
	 * Keep coins for the chain spends of the private splice profile's
	 * channels (#2187 Step 6c1, section 3). The node gives the rule once
	 * to each provider it holds; the provider reads it at every selection
	 * and every renewal, under its selection lock. While the rule answers,
	 * the provider keeps the `held` outpoints frozen whether or not the
	 * wallet lists them, and keeps `spends` confirmed P2WPKH coins of at
	 * least `coinSatoshis`, smallest first, frozen from every selection but
	 * a fee bump's, and as many as `toCome` counts where that is more, of
	 * those no larger than it says. A rule that throws counts as its last
	 * answer. One that
	 * answers undefined holds nothing: as with the switch off, the held
	 * outpoints lose their protection and the kept coins their renewal, as
	 * at the base (diff review NOTE-1); the node answers undefined only with
	 * the switch off or no payments host, which do not change while it runs.
	 * No selection fails for the rule.
	 */
	keepSponsorCoins?(rule: () => ISponsorCoinRule | undefined): void;
	/**
	 * How many confirmed P2WPKH coins of at least `coinSatoshis` the wallet
	 * lists that no other spend holds, the kept ones included (#2187 Step
	 * 6c1, section 3.4). A provider without it reads 0 ready: with the
	 * switch on, every forward with a leg on a channel of the private
	 * splice profile is then refused, and with requireFeeCoinsToSettle
	 * every settle on one (#2187 Step 6c2).
	 */
	sponsorCoinsReady?(coinSatoshis: bigint): number;

	/**
	 * Release the pledges holding these exact outpoints (optional). Called when
	 * a v2 open is conclusively dead before any tx_signatures were released, so
	 * its reserved coins return to the spendable pool at once instead of
	 * waiting out the pledge TTL (issue #311). `txid` is display-order hex.
	 *
	 * Implementations must only unfreeze coins they themselves pledged (never
	 * user freezes), must ignore unknown outpoints, and must be idempotent.
	 *
	 * With `lost`, they were pledged for a funding that can never confirm. That
	 * can be said more than once, so what has another owner since stays pledged:
	 * what the rule's `owed` names, and for its own time what a talk has chosen.
	 */
	releaseInputPledges?(
		outpoints: Array<{ txid: string; vout: number }>,
		lost?: true
	): Promise<void>;

	/**
	 * Splice-in (optional): select wallet UTXOs covering `amountSats` plus fees
	 * and return them as splice inputs (each with its prevTx, value and a
	 * witness-signing closure) along with a change script. Required for
	 * `node.spliceIn` to fund the channel increase from the on-chain wallet.
	 *
	 * Sized with the SPLICE weight (estimateSpliceTxWeight), which includes the
	 * shared 2-of-2 funding input a splice always spends. A v2 open funding
	 * transaction has no such input, so this is NOT the right selector for a
	 * dual-funding contribution: use selectDualFundingInputs, which the v2 open
	 * paths prefer and fall back from to this method only for providers that
	 * predate it (issue #380).
	 */
	selectSpliceInputs?(
		amountSats: bigint,
		feeratePerKw: number,
		opts?: IUtxoSelectionOpts,
		taprootSharedInput?: boolean
	): Promise<{
		inputs: import('../channel/channel').ISpliceWalletInput[];
		changeScript: Buffer;
	}>;

	/**
	 * Price a splice-in without performing one (optional): the fee and the
	 * largest fundable amount at this feerate, computed with the same UTXO
	 * filter and weight formula selectSpliceInputs will use.
	 */
	quoteSpliceIn?(
		feeratePerKw: number,
		taprootSharedInput?: boolean
	): {
		spendableSats: bigint;
		feeSats: bigint;
		maxAmountSats: bigint;
		inputCount: number;
	};

	/**
	 * Whether this provider can prepare, durably and within a bound, the fee
	 * inputs a fixed asset HTLC output set needs. An asset channel is opened
	 * with fixed HTLC outputs only when this answers true.
	 */
	supportsFixedOutputFees?(): boolean;
	/**
	 * Price a max (sweep-everything) dual-funded v2 open (optional; required,
	 * with selectMaxDualFundingInputs, for openChannel with fundMax toward a
	 * dual-fund peer). Synchronous because open_channel2 commits
	 * funding_satoshis up front. The quote prices contributing EVERY spendable
	 * UTXO as the initiator at this feerate using the SAME weight formula the
	 * channel's contribution computation applies
	 * (dualFundingContributionWeight), so the committed amount leaves exactly
	 * the interactive-tx fee behind and the funding transaction carries no
	 * change output.
	 */
	quoteDualFundingMax?(feeratePerKw: number): {
		/** spendableSats minus feeSats (0n when the fee exceeds the balance). */
		fundingSatoshis: bigint;
		spendableSats: bigint;
		feeSats: bigint;
		inputCount: number;
	};

	/**
	 * Select EVERY spendable wallet UTXO for a max dual-funded open (optional,
	 * paired with quoteDualFundingMax). The channel derives change as
	 * inputs - contribution - fee, which lands on exactly zero when the
	 * balance is unchanged since the quote; a deposit that lands in between
	 * simply becomes change (or extra fee below the dust limit), and a spend
	 * in between aborts the open as underfunded rather than guessing.
	 */
	selectMaxDualFundingInputs?(): Promise<{
		inputs: import('../channel/channel').ISpliceWalletInput[];
		changeScript: Buffer;
	}>;

	/**
	 * Select wallet UTXOs to fund a dual-funded (v2 open) contribution of
	 * `amountSats` (optional; used by the opener's auto-funding, a lease
	 * seller's acceptor contribution and an RBF contribution raise).
	 *
	 * The target MUST be priced with dualFundingContributionWeight(count,
	 * initiator) from channel/splice-weight, the SAME formula the channel's
	 * contribution computation applies to derive change as
	 * inputs - contribution - fee. Sizing with the splice weight instead
	 * under-reserves once the input count grows past the point where the
	 * splice estimator's shared-funding-input term stops covering the
	 * difference, and the open then dies as underfunded after accept_channel2
	 * (issue #380).
	 *
	 * `initiator` selects our fee share: the initiator additionally pays the
	 * common transaction fields and the shared funding output.
	 *
	 * `topUp` marks an `amountSats` that already covers those fixed terms
	 * because the contribution already holds registered inputs (an RBF raise).
	 * Such a selection MUST charge only dualFundingTopUpWeight(count), the
	 * marginal per-input weight; charging a second full contribution
	 * double-counts the fixed terms and refuses a raise the wallet can afford.
	 */
	selectDualFundingInputs?(
		amountSats: bigint,
		feeratePerKw: number,
		initiator: boolean,
		topUp?: boolean,
		opts?: IUtxoSelectionOpts
	): Promise<{
		inputs: import('../channel/channel').ISpliceWalletInput[];
		changeScript: Buffer;
	}>;

	/**
	 * Anchor fee-bumping (optional): select wallet UTXOs to fund a fee bump and
	 * return them (each with prevTx, value and a witness-signing closure) plus a
	 * change script. Used to attach a fee input to a zero-fee second-level HTLC
	 * tx, or to build a CPFP child that spends a commitment's local anchor.
	 *
	 * `targetFeeSats` is the fee the bumped transaction must pay EXCLUDING the
	 * wallet's own added inputs and change output — the provider accounts for the
	 * marginal weight of those itself. The caller (chain layer) finalises the
	 * change amount from the fully-assembled transaction.
	 */
	selectFeeBumpInputs?(
		targetFeeSats: bigint,
		feeratePerKw: number,
		opts?: IFeeBumpSelectionOpts
	): Promise<{
		inputs: import('../channel/channel').ISpliceWalletInput[];
		changeScript: Buffer;
		/** Required independent no-change fee cap for fixed-output HTLCs. */
		maxFeeSatoshis?: bigint;
	}>;
	/**
	 * Restore owned, still-pledged P2WPKH signers without releasing their
	 * reservations.
	 *
	 * With `opts.spentBy` (#2187 Step 6b2), the mode restores instead the
	 * coins that a named unconfirmed wallet transaction already spends, so
	 * the caller can sign a replacement of it: only a coin the wallet does
	 * not list, spent by a named transaction whose every output pays a
	 * P2WPKH script the wallet derives and of which the wallet lists an
	 * output, and a listed coin only when it is the provider's owned pledge
	 * held for a channel's close on the chain (`keepSponsorCoins`, #2187
	 * Step 6c3). Such a coin is not pledged. It
	 * trusts the wallet's server, as the wallet's listing does. An empty
	 * `spentBy` is as none.
	 *
	 * With `opts.unsent`, the inputs are the change of transactions of this
	 * node's own that no server has yet. The caller sends them together with
	 * what spends them. Their scripts have to be the wallet's, and nothing is
	 * pledged.
	 */
	restoreFeeBumpInputs?(
		inputs: readonly {
			prevTx: Buffer;
			prevOutputIndex: number;
			sequence: number;
		}[],
		opts?: { spentBy?: readonly string[]; unsent?: true }
	): Promise<import('../channel/channel').ISpliceWalletInput[]>;
}

/**
 * LightningNode construction options. The INodeConfig table in
 * src/lightning/README.md is generated from this interface (`npm run
 * docs:tables`), so the description of each field lives here. The defaults
 * live in `resolveNodeConfig`.
 */
export interface INodeConfig {
	/** One-way reserve waivers for new private home channels. */
	zeroReserve?: import('../channel/zero-reserve').IZeroReserveConfig;
	/** The node identity key (32 bytes); its public key is the node id. */
	nodePrivateKey: Buffer;
	/** The network for invoices and chain hashes (default REGTEST). */
	network?: Network;
	/**
	 * Parameters for new channels. Not a partial: supply every field or omit
	 * it to take the defaults.
	 */
	channelConfig?: IChannelConfig;
	/** This node's channel basepoints, the public keys channel keys derive from. */
	channelBasepoints: IChannelBasepoints;
	/** 32-byte seed for the per-commitment secrets (shachain). */
	perCommitmentSeed: Buffer;
	/** 32-byte private key for the 2-of-2 funding output. */
	fundingPrivkey: Buffer;
	/**
	 * Custom channel signer factory (ISigner) so channel signing keys can
	 * live out of process (remote/external signer). When set it replaces the
	 * internal ChannelSigner construction for every channel, keyed by the
	 * channel's key index. Library-level injection only (no transport). The
	 * raw key Buffers above remain required for non-signer paths (sweeps,
	 * chain monitors); with a factory they are simply never used to sign
	 * channel commitments.
	 */
	signerFactory?: SignerFactory;
	/** HTLC basepoint secret for signing HTLC second-level transactions */
	htlcBasepointSecret?: Buffer;
	/** Revocation basepoint secret for penalty sweeps */
	revocationBasepointSecret?: Buffer;
	/** Payment basepoint secret for to_remote claims */
	paymentBasepointSecret?: Buffer;
	/** Delayed payment basepoint secret for to_local claims */
	delayedPaymentBasepointSecret?: Buffer;
	/** Funding provider for auto-funding channels (builds + broadcasts funding tx) */
	fundingProvider?: IFundingProvider;
	/** Enable PeerManager networking (default false — backward compatible) */
	enableNetworking?: boolean;
	/** Features to advertise in init messages */
	localFeatures?: FeatureFlags;
	/** Chain hashes for init messages */
	chainHashes?: Buffer[];
	/** Enable auto-reconnection (default false) */
	autoReconnect?: boolean;
	/**
	 * Async receive (issue #708): when an LSP reports holds parked for this
	 * node, sign and send the release capability automatically for holds
	 * whose payment the node can vouch for (default true). Off, the host
	 * releases from the 'payment:held-notice' event via sendAsyncRelease.
	 */
	autoReleaseHeldForwards?: boolean;
	/**
	 * Async receive service, LSP role (issue #709). Absent or `enabled:
	 * false` (the default): this node parks NO hold_htlc forward, advertises
	 * no ASYNC_RECEIVE_SERVICE bit and answers no registration; the marker
	 * is treated as an unknown odd TLV. Enabled: channel peers may register
	 * (signed grant with the ceilings and fee schedule below) and only holds
	 * under an active registration are admitted, within the limits.
	 */
	asyncReceiveService?: import('../async-payments/types').IAsyncReceiveServiceConfig;
	/** The FFOR roles this node plays for its peers. */
	ffor?: {
		/**
		 * Whether this node answers ff_init as a settlement peer, and on what
		 * terms (issue #729). Absent answers on any terms (the library
		 * default); a daemon passes `enabled: false` unless its operator
		 * opted in.
		 */
		settle?: IFforSettlePolicy;
		/**
		 * FFOR concurrent receive (docs/specs/CONCURRENT-RECEIVE.md). Enabled
		 * by default when option_ff_receive and option_quiesce are present.
		 * Explicit true requires both dependencies. Explicit false clears bits
		 * 442/443 and refuses peers requiring the feature. Epochs still select
		 * their profile explicitly. To refuse only new concurrent books, set
		 * `ffor.settle.allowConcurrent: false` and retain this advertisement
		 * for existing books. The feature assignment remains experimental.
		 */
		concurrent?: {
			/** Advertise concurrent receive, feature bits 442/443. */
			enabled: boolean;
		};
		/**
		 * FFOR D-R receipt witness (spec section 9.6): store a
		 * receiver-encrypted record of every delegated preimage this node
		 * relays, before propagating the fulfil, and serve it to the receiver
		 * on return. Disabled by default.
		 */
		witness?: IFforWitnessConfig;
		/**
		 * FFOR BOLT 12 issuer (spec section 9.7): answer invoice_requests for
		 * offers a receiver delegated to this node, one fixed-amount slot per
		 * invoice. Needs `ffor.witness` (the issuer is co-hosted with the
		 * first witness, whose mailbox holds the book). Disabled by default.
		 */
		issuer?: IFforIssuerConfig;
	};
	/** @deprecated Use `ffor.witness`. */
	fforWitness?: IFforWitnessConfig;
	/** @deprecated Use `ffor.issuer`. */
	fforIssuer?: IFforIssuerConfig;
	/** @deprecated Use `ffor.settle`. */
	fforSettle?: IFforSettlePolicy;
	/** @deprecated Use `ffor.concurrent`. */
	fforConcurrent?: {
		/** Advertise concurrent receive, feature bits 442/443. */
		enabled: boolean;
	};
	/** Max reconnect delay in ms */
	maxReconnectDelay?: number;
	/** Inbound peer connections (default 125). Once this many are up, only
	 *  peers holding a channel with this node are admitted. */
	maxInboundPeers?: number;
	/** Resource management config */
	resourceConfig?: IResourceConfig;
	/** Storage backend for persistence */
	storage?: IStorageBackend;
	/**
	 * Recovery Protocol journal (docs/RECOVERY-PROTOCOL.md 5.3, Phase 2).
	 * Default OFF: when enabled (and the storage backend supports frames),
	 * every safety-critical transition also appends an encrypted, hash-chained
	 * frame in the same transaction, with periodic full-state snapshots and
	 * compaction. With `peerStorageEnabled` too, the node also distributes a
	 * Recovery Capsule over peer_storage (5.4, Phase 3): SCB + journal
	 * locator, with the full journal inline whenever it fits, refreshed on
	 * journaled commits at most once per minute. Purely additive; disabling
	 * it changes nothing else.
	 */
	/**
	 * Serve the reference guardian to other nodes over bolt8 sessions
	 * (docs/RECOVERY-GUARDIAN-WIRE.md 2.7, issue #699). Requires networking.
	 * Independent of this node's own `recovery` settings: a node can guard
	 * strangers while using no guardians itself, and keeps serving them while
	 * its own writer lease is quarantined (the guardian-only lane), which is
	 * what lets nodes that guard each other restart together.
	 */
	guardianHost?: IGuardianHostConfig;
	/**
	 * The Recovery Protocol journal and its guardian replication
	 * (docs/RECOVERY-PROTOCOL.md). Off unless `enabled` is true and the
	 * storage backend supports the journal.
	 */
	recovery?: {
		/** Keep the hash-chained recovery journal. */
		enabled?: boolean;
		/**
		 * How durable a safety transition must be before the wire messages it
		 * authorizes may reach the peer (5.8, Phase 6). Defaults to
		 * `async-remote`, which is the node's pre-Phase-6 conduct: fsync,
		 * continue, replicate in the background.
		 *
		 * `quorum` is the only value that changes behaviour. It holds
		 * revoke_and_ack, update_fulfill_htlc, commitment_signed, the
		 * irreversible splice messages and the data-loss error until the
		 * journal frame behind them has reached a guardian quorum, and it
		 * REQUIRES `barrier`. What it buys is the Tier 3 guarantee: once a
		 * peer has seen new channel state from us, sufficient remote
		 * information already exists to restore that state, so a restored
		 * device resumes the channel instead of falling back to DLP.
		 *
		 * Quorum is sticky. Once this journal has written quorum frames the
		 * writer stays in quorum mode whatever this says, because a certified
		 * head reading 'quorum' must never be followed by an unbarriered
		 * frame. Leaving the mode means starting a new namespace, not editing
		 * a config value.
		 */
		durability?: RecoveryDurability;
		/**
		 * The barrier itself (5.8, Phase 6). Built outside the node with its
		 * guardian set, exactly as `startupGate` is, and required whenever
		 * `durability` resolves to `quorum`. It also drives replication in
		 * every mode, so an `async-remote` node passes one too if it wants its
		 * journal replicated at all.
		 *
		 * Its pump is kicked by three things: a commit, a barrier waiter, and
		 * ownership settling. The node performs the third when a `startupGate`
		 * is configured alongside it. WITHOUT a gate it is the integrator's
		 * job: call `barrier.kickReplication()` as soon as the barrier's
		 * `lease` closure starts returning the new lease, or a frame committed
		 * before ownership settled stays unreplicated until the next commit,
		 * which on a quiet node is never.
		 */
		barrier?: DurabilityBarrier;
		/**
		 * Frames compaction will hold back for a guardian that has not caught
		 * up, before pruning anyway.
		 *
		 * Defaults to 1024 in `local` and `async-remote`, where a dead replica
		 * costs durability alone and unbounded disk is the worse failure. In
		 * `quorum` there is NO default: crossing the ceiling deletes frames
		 * fewer than `required` guardians ever accepted, so those frames exist
		 * nowhere and the namespace is finished. Setting this in quorum mode is
		 * opting in to that outcome.
		 */
		maxRetainedFrameGap?: number;
		/** Delta frames between full-state snapshots (default 256). */
		snapshotIntervalFrames?: number;
		/**
		 * Delta plaintext bytes between snapshots, whichever of the two
		 * limits trips first (default 4 MiB).
		 */
		snapshotIntervalBytes?: number;
		/**
		 * Startup ownership quarantine (5.6, Phase 5). A guardian-backed
		 * node MUST pass its gate HERE, at construction, never afterward:
		 * the constructor schedules auto-reconnect dials, so a gate
		 * installed later races them and can lose. With a gate present the
		 * node starts quarantined and refuses ALL peer contact, inbound and
		 * outbound, including connection establishment itself, until a
		 * guardian quorum confirms the writer lease via gate.confirm(); a
		 * proven newer epoch fences the node permanently instead. Omit only
		 * for a node genuinely running without guardians.
		 */
		startupGate?: GuardianStartupGate;
		/**
		 * Guardian locators embedded in every Recovery Capsule the node
		 * pushes to storage peers (5.4; wire 2.4 for the recoverable
		 * credential), so a seed restore finds the guardian set from peer
		 * storage alone instead of needing it from configuration. Pure data:
		 * the node never dials a descriptor, the barrier and gate above
		 * already hold the clients. `buildGuardianRecovery` fills this from
		 * the parsed set; a peer-storage-only node has none.
		 */
		guardians?: GuardianDescriptor[];
		/**
		 * How long an inbound channel_reestablish naming a channel this node
		 * has NO record of is held before the BOLT 1 error goes out (5.7,
		 * issue #462). Absent or 0 answers immediately, which is what every
		 * mode but peer-storage wants.
		 *
		 * Set it on a node that may be an INCOMPLETE restore target. A node
		 * restoring over peer_storage boots on a deliberately empty database
		 * and receives the peer's reestablish in the same instant as the
		 * Recovery Capsule that would answer it, so failing the channel there
		 * force-closes exactly the channel the restore is about to resume.
		 * The peer waits indefinitely for silence and permanently for an
		 * error, so the deferral costs nothing and buys the restore window.
		 * The error is deferred, never dropped.
		 *
		 * Guardian modes have no use for it: their startup gate already
		 * refuses all peer contact until ownership is confirmed, and a
		 * guardian restore rebuilds the database before the node runs.
		 */
		unknownChannelReestablishHoldMs?: number;
	};
	/** Chain backend for blockchain monitoring (Electrum, Esplora, etc.) */
	chainBackend?: IChainBackend;
	/** HTLC safety margin in blocks before force-failing expiring HTLCs (default 6) */
	htlcSafetyMargin?: number;
	/** Whether and on what terms this node relays third-party HTLCs. */
	forwarding?: {
		/**
		 * Whether to relay third-party HTLCs (be a routing hop). Default true,
		 * which preserves the historical behaviour: any node with an announced
		 * channel forwards. Set false to decline all forwards (a wallet that
		 * does not want to route); declined forwards fail back promptly with
		 * temporary_node_failure, and our channel_updates advertise the BOLT 7
		 * disable bit so route finders stop selecting us. Does not affect our
		 * own sends or receives.
		 */
		enabled?: boolean;
		/** CLTV delta for forwarding (default 40). */
		cltvDelta?: number;
		/** Base fee in msat for forwarding (default 1000). */
		feeBaseMsat?: number;
		/** Proportional fee in millionths for forwarding (default 1). */
		feePropMillionths?: number;
		/**
		 * How long a forward may still satisfy the PREVIOUS policy after a fee
		 * or CLTV increase on a channel (default 600000, ten minutes; 0
		 * disables). A receiver authors the relay terms of a blinded path from
		 * the policy it read at build time and a blinded payer cannot retry
		 * with new terms, so the window lets outstanding invoices survive a
		 * bump, the way a channel_update's grace does for cleartext forwards.
		 */
		policyGraceMs?: number;
	};
	/** @deprecated Use `forwarding.enabled`. */
	forwardingEnabled?: boolean;
	/**
	 * Whether to signature-verify foreign broadcast gossip at intake. Default
	 * false: entries are admitted with deferred provenance and verified only
	 * when a gossip query asks for them, which skips nearly the entire
	 * first-dump verification cost for wallet nodes (issue #443). Nothing
	 * unverified is ever served to gossip queries in either mode. Set true on
	 * relay-class nodes that want to serve the graph: intake and restore then
	 * verify eagerly, and signatureless RGS-primed entries are re-requested
	 * from peers so their signed copies become servable.
	 */
	eagerGossipVerify?: boolean;
	/**
	 * Bring back the stored network map a time slice at a time after the
	 * constructor returns, rather than inside it (default false). A phone's
	 * JavaScript thread is otherwise held for seconds as its wallet opens.
	 * Until the restore ends, gossip that would write the graph waits for it,
	 * and route finding finishes it first (whenGraphRestored).
	 */
	cooperativeGraphRestore?: boolean;
	/**
	 * JIT channel receive, LSP role (issue #594): hold HTLCs addressed to
	 * intercept SCIDs this node minted for wallet peers, fund a zero-conf
	 * channel to the client (or splice its existing one bigger), then forward.
	 * Off unless `enabled` is set; the caps in IJitReceiveConfig are the only
	 * ceiling on what this node will front with its own coins.
	 */
	jitReceive?: import('../liquidity/jit-receive').IJitReceiveConfig;
	/**
	 * JIT channel receive, WALLET role (issue #595): the most this node will
	 * let an LSP quote before `requestJitReceive` refuses the ack. Separate
	 * from `jitReceive`, which is the LSP role: a wallet that only receives
	 * runs no engine, and a node that runs the engine need not buy from
	 * anybody. Defaults are blunt refusal ceilings, not a price.
	 */
	jitReceiveClient?: {
		/** Flat part ceiling (sat); default JIT_CLIENT_MAX_FLAT_FEE_SAT. */
		maxFlatFeeSat?: bigint;
		/** Proportional part ceiling (ppm); default JIT_CLIENT_MAX_FEE_PPM. */
		maxFeePpm?: number;
	};
	/**
	 * Third-party direct funding (issue #532 phase 4): an unrelated payer's
	 * on-chain payment becomes this node's channel funding. Absent means the
	 * whole feature, lanes included, is never constructed.
	 *
	 * Present is not the same as active: the receiver serves nothing until an
	 * operator names a liquidity peer to negotiate the funding with, and mints
	 * nothing until `mintDirectFundingRequest` is called.
	 */
	directFunding?: IDirectFundingNodeConfig;
	/**
	 * Swap provider foundations (issue #737): the durable swap ledger and the
	 * operator's exposure and confirmation policies. The provider engines
	 * arrive separately; with `enabled` the ledger is built and rehydrated at
	 * construction so no engine ever serves from an empty view.
	 */
	swaps?: ISwapNodeConfig;
	/** @deprecated Use `forwarding.cltvDelta`. */
	forwardingCltvDelta?: number;
	/** @deprecated Use `forwarding.feeBaseMsat`. */
	forwardingFeeBaseMsat?: number;
	/** @deprecated Use `forwarding.feePropMillionths`. */
	forwardingFeePropMillionths?: number;
	/** @deprecated Use `forwarding.policyGraceMs`. */
	forwardingPolicyGraceMs?: number;
	/** MPP partial payment timeout in ms (default 60000) */
	mppTimeoutMs?: number;
	/**
	 * Human-readable node alias (max 32 bytes UTF-8, per BOLT 7). The node
	 * refuses to start if it holds a character BOLT 1 forbids: control,
	 * format (zero-width, bidi), private-use, unassigned, U+2028 or U+2029.
	 */
	alias?: string;
	/** Addresses to advertise in our node_announcement (BOLT 7 descriptors,
	 *  e.g. from parseAnnouncedAddress). Only meaningful once the node has at
	 *  least one announced (public) channel. */
	announcedAddresses?: INodeAddress[];
	/** SOCKS5 proxy for outbound peer connections (e.g. Tor on 127.0.0.1:9050) */
	socks5Proxy?: {
		/** Proxy host. */
		host: string;
		/** Proxy port. */
		port: number;
	};
	/**
	 * Which destinations ride socks5Proxy (default 'all'). 'all' sends every
	 * public host through it; 'onion' sends only .onion hosts through it and
	 * dials public clearnet directly (LND's tor.skip-proxy-for-clearnet-targets,
	 * "hybrid mode"). Private and loopback hosts are always dialed directly.
	 * Applies to peer dials and watchtower connections alike; it has no effect
	 * without socks5Proxy, since .onion then falls back to 127.0.0.1:9050 and
	 * everything else is direct already.
	 */
	socks5ProxyScope?: Socks5ProxyScope;
	/**
	 * How addresses the operator did not choose are dialed (default 'any'):
	 * a channel peer's announced reconnect addresses, a node id resolved
	 * through the gossip graph or DNS seeds, a direct-funding lane a
	 * counterparty named. 'proxy-only' sends those dials through socks5Proxy
	 * whatever socks5ProxyScope says, and refuses them when no proxy carries
	 * them, so nobody can learn this node's address by naming one of their
	 * own. Addresses passed to connectPeer are not affected. Always
	 * 'proxy-only' when iroh.relayOnly is set.
	 */
	learnedAddressDials?: LearnedAddressDials;
	/**
	 * WebSocket constructor for outbound WS peer connections. Defaults to the
	 * in-repo RFC-cased Node client under Node (CLN's ws listener rejects the
	 * built-in WebSocket's lowercased headers) and to globalThis.WebSocket in
	 * browsers. Only consulted when a peer is dialed with transport
	 * {type: 'ws'} and the dial is a direct one; mirrors how electrumOptions
	 * injects net/tls. A dial that the SOCKS5 proxy carries is made by the
	 * in-repo client over the proxy's socket, and fails where that client
	 * cannot run.
	 */
	webSocketImpl?: WebSocketConstructor;
	/**
	 * Opt-in Iroh endpoint, supplied by Node or a native mobile bridge.
	 * `relayOnly: true` keeps every Iroh connection on the relay so a peer
	 * never learns this node's IP address (the relay operator still does);
	 * it needs a factory whose endpoint reports IIrohEndpoint.relayOnly, and
	 * it switches learnedAddressDials to 'proxy-only'.
	 */
	iroh?: import('../transport/iroh').IIrohConfig;
	/**
	 * Opt-in Porch relays (docs/PORCH-PROTOCOL.md): the node dials out to
	 * each and waits there, so it can be reached by a `wss://` link that does
	 * not say where it runs. Started with listenPorch(). Setting it switches
	 * learnedAddressDials to 'proxy-only'.
	 */
	porch?: IPorchConfig;
	/**
	 * Watchtowers to ship encrypted justice data to at every revocation, as
	 * `pubkey@host:port` URIs (LND altruist wtwire protocol). Empty/undefined
	 * disables the watchtower client entirely.
	 */
	watchtowers?: string[];
	/** Prefer anchor channels (option_anchors_zero_fee_htlc_tx) when opening channels */
	preferAnchors?: boolean;
	/**
	 * option_wumbo (large_channels, bit 18, default false): advertise the bit
	 * and lift the BOLT 2 2^24 sat funding cap to MAX_WUMBO_FUNDING_SATOSHIS
	 * (10 BTC) for peers that also advertise it. Opens/accepts/splices with
	 * non-wumbo peers keep the 2^24 cap.
	 */
	largeChannels?: boolean;
	/**
	 * Propose simple taproot channels (option_taproot) when opening channels.
	 * MuSig2 funding and commitment signing (deterministic verification nonces)
	 * are fully wired into the live state machine; the complete lifecycle
	 * (open, payments both directions, reestablish, cooperative close, force
	 * close) is validated against LND on regtest. Off by default because the
	 * feature bit is still in staging upstream (180/181); not recommended for
	 * mainnet balances yet.
	 */
	preferTaproot?: boolean;
	/**
	 * Asset channels (Taproot Assets, as LND and tapd deploy them): a provider
	 * that commits a second asset to taproot channels, and the callbacks that
	 * tie funding, payment and forwarding to the host's asset protocol. Setting
	 * it advertises the taproot overlay feature (optional bit 2025) with the
	 * simple taproot bit it depends on (181), which takes option_simple_close
	 * off the advertisement like any taproot advertisement does, and makes
	 * the node read the custom records (TLV types at or above 65536) of a
	 * peer's init. Unset, the default, the node sets none of those bits and
	 * rejects an unknown even init record as before.
	 *
	 * The provider is never stored: it is attached again to every asset
	 * channel on restore. A node started without it over storage that holds
	 * asset channels throws `AuxiliaryProviderRequiredError` before it
	 * rewrites any row, rather than run those channels as ordinary ones. So
	 * does one over a final wallet that holds an asset, also when
	 * `dualFunding` is absent, cannot run its channels, or does not declare
	 * payments while one is in flight.
	 */
	auxiliaryChannels?: IAuxiliaryChannelConfig;
	/**
	 * Called once with the node when it is built, before it restores from
	 * storage: so before any stored channel can call a hook of
	 * `auxiliaryChannels`. A host whose hooks need the node binds it here
	 * (issue #2093). Synchronous. A throw ends the construction before a
	 * stored row is read or rewritten. Unset, the default, nothing is called.
	 */
	beforeRestore?: (node: import('./lightning-node').LightningNode) => void;
	/**
	 * For a final wallet made for conversions that runs under mainnet's rules
	 * without `auxiliaryChannels`: the node IDs of the peers that it opens
	 * plain final channels with, by either side. Without one it opens none and
	 * does not set the bit for them. Read at an opening only. Every other
	 * wallet ignores it.
	 */
	finalChannelPeers?: string[];
	/**
	 * Liquidity ads (bLIP-0051) SELLER policy: when set, an inbound
	 * open_channel2 carrying request_funds is answered with a signed will_fund
	 * at these rates and the requested contribution is funded from the node's
	 * on-chain wallet (fundingProvider). Leave unset to never sell leases.
	 */
	leaseRates?: import('../gossip/types').ILeaseRates;
	/**
	 * BOLT 1 peer storage (option_provide_storage, default true): store the
	 * latest peer_storage blob per channel/trusted peer and return it on
	 * reconnect, and push our own blob (set via distributePeerStorage) to
	 * capable peers. When false the feature bit is not advertised and both
	 * directions are disabled.
	 */
	peerStorageEnabled?: boolean;
	/** Fee estimator for dynamic fee rates */
	feeEstimator?: IFeeEstimator;
	/**
	 * Leveled diagnostic logger (debug/info/warn/error). Defaults to a no-op
	 * logger (the node is silent today), so injecting one only adds output.
	 * Every structured action log entry is mirrored to logger.debug as
	 * "category:action" alongside the persisted action log.
	 */
	logger?: ILogger;
	/**
	 * Log every non-gossip wire message (direction, type name, length; no
	 * payloads) at logger.info: true for every peer, or a list of peer
	 * pubkeys. Off by default. Ping and pong are never traced.
	 */
	wireTrace?: boolean | string[];
	/** Maximum payment retries (default 3) */
	maxPaymentRetries?: number;
	/** Global HTLC limit across all channels (default 1000) */
	maxTotalInFlightHtlcs?: number;
	/**
	 * BOLT 2 quiescence watchdog window in ms (default 60_000): "MUST
	 * disconnect after 60 seconds of quiescence if the HTLCs are pending".
	 * Injectable so tests can shrink it.
	 */
	quiescenceTimeoutMs?: number;
	/** Starting channel key index (for per-channel HD derivation) */
	nextChannelIndex?: number;
	/**
	 * Per-channel key derivation callback, producing unique keys per channel
	 * index. MUST be pure and deterministic: the same index has to answer
	 * with the same key material for the life of the wallet, since a
	 * channel's basepoints are committed to on chain while its signing
	 * secrets are re-derived on every restart and every recovery.
	 */
	channelKeyDeriver?: (channelIndex: number) => IPerChannelKeys;
	/**
	 * Fence on brand-new channels (issue #906), passed through to the
	 * channel manager: while it answers a reason, every open, outbound or
	 * inbound, is refused with it and no channel key index is consumed. The
	 * daemon supplies it during active capsule auto-apply or a rebuild, and
	 * while its block height is zero. Idle or refused auto-apply permits
	 * opens at a nonzero height. Unset, opens are never fenced.
	 */
	newChannelsRefused?: () => string | null;
	/** Per-peer rate limit config */
	rateLimitConfig?: {
		/** HTLCs per second per peer (default 30). */
		maxHtlcsPerSecond?: number;
		/** Bucket capacity as a multiple of maxHtlcsPerSecond (default 2). */
		burstMultiplier?: number;
	};
	/** Number of blocks a channel can remain in AWAITING_REESTABLISH before force-closing (default 2016 ≈ 2 weeks) */
	reestablishTimeoutBlocks?: number;
	/**
	 * Periodically bump channel commitment feerates via update_fee from the fee
	 * estimator (default false). Off by default: an uncommitted/unsynced fee bump
	 * desyncs the commitment transactions and breaks subsequent HTLCs.
	 */
	autoUpdateChannelFees?: boolean;
	/**
	 * Output script that on-chain force-close sweeps (to_local after CSV, our
	 * to_remote claim on a remote force-close) pay into. Should be an address the
	 * caller's on-chain wallet owns and scans, so recovered funds show up in the
	 * wallet balance and are spendable. Defaults to P2WPKH(fundingPubkey) — an
	 * LN-key address the wallet does NOT track — for backward compatibility.
	 */
	sweepDestinationScript?: Buffer;
	/**
	 * Automatic circular rebalancing (default DISABLED). When enabled, a
	 * periodic scan runs the advisor's rebalance plan via
	 * executeRebalanceRecommendations, spending at most budgetSatsPerDay in
	 * routing fees per UTC day (tracked in memory and persisted via metadata).
	 */
	autoRebalance?: IAutoRebalanceConfig;
	/**
	 * Automatic routing-fee (ppm) tuning (default DISABLED). When enabled, a
	 * periodic loop nudges each channel's proportional fee up 25% when its
	 * outbound side is depleted but still forwarding, and down 25% when it saw
	 * no forwards in the window, clamped to [floorPpm, ceilPpm].
	 */
	autoTuneFees?: IAutoTuneFeesConfig;
}

/** The INodeConfig fields `LightningNode.fromMnemonic` derives from the seed. */
type SeedDerivedNodeConfigKey =
	| 'nodePrivateKey'
	| 'channelBasepoints'
	| 'perCommitmentSeed'
	| 'fundingPrivkey'
	| 'htlcBasepointSecret'
	| 'revocationBasepointSecret'
	| 'paymentBasepointSecret'
	| 'delayedPaymentBasepointSecret';

/**
 * Options for `LightningNode.fromMnemonic`: every INodeConfig option except
 * the key material, which is derived from the seed.
 */
export type LightningNodeSeedOptions = Omit<
	INodeConfig,
	SeedDerivedNodeConfigKey | 'iroh' | 'porch'
> & {
	/** BIP39 passphrase. */
	passphrase?: string;
	/**
	 * The BIP39 seed of `mnemonic` and `passphrase`, for a caller that
	 * already holds it: skips the PBKDF2 pass. It is not checked against
	 * the mnemonic, so it must be that mnemonic's seed.
	 */
	seed?: Buffer;
	/** BIP32 coin type of the Lightning key paths (default LnCoinType.REGTEST). */
	coinType?: number;
	/** Opt-in Iroh endpoint. Its secret key is derived from the seed. */
	iroh?: Omit<IIrohConfig, 'secretKey'>;
	/**
	 * Opt-in Porch relays. The host key is derived from the seed, and so is
	 * the one link served when `tags` is left out.
	 */
	porch?: Omit<IPorchConfig, 'hostSecret' | 'tags'> & {
		tags?: IPorchConfig['tags'];
	};
};

// ─── Direct funding ───

/**
 * The operator policy for third-party direct funding (#613). Everything here is
 * settable at runtime through `LightningNode.setDirectFundingPolicy`, which is
 * what `POST /direct-funding/configure` drives; the values passed at
 * construction are the starting point, and the persisted policy wins over them
 * on a restart.
 */
export interface IDirectFundingPolicy {
	/**
	 * The peer a direct-funded channel is negotiated with when the request
	 * bound no peer of its own (`mintDirectFundingRequest`, issue #1922).
	 */
	liquidityPeer?: string;
	/** Where that peer is reachable, for the relay and onion descriptors. */
	liquidityHost?: string;
	liquidityPort?: number;
	/** Smallest offer this receiver serves; the 5000 sat floor applies under it. */
	minAmountSat?: number;
	/** Largest offer this receiver serves. Unset means no ceiling. */
	maxAmountSat?: number;
	/** Let a direct-funded open go zero-conf (the app calls this `trusted`). */
	allowZeroConf?: boolean;
	/**
	 * Serve offers by splicing an existing channel rather than opening one.
	 * On its own this admits paired payers; `allowUnpairedSplice` widens it.
	 */
	allowSplice?: boolean;
	/**
	 * Let an unpaired payer splice the existing channel too, when its coin is
	 * confirmed (issue #760). Its splice locks at `unpairedSpliceDepth`
	 * confirmations whatever the channel type; an unconfirmed stranger coin
	 * still gets a new confirmed channel.
	 */
	allowUnpairedSplice?: boolean;
	/**
	 * Confirmations an unpaired payer's splice waits for before it locks,
	 * 1..2016; default 3, the ordinary channel's confirmation depth.
	 */
	unpairedSpliceDepth?: number;
	/**
	 * Inbound liquidity the operator would like bought alongside. Recorded and
	 * reported so the operator surface can round-trip it; nothing consumes it
	 * yet, because buying a lease alongside a direct-funded open is not part of
	 * the ported protocol.
	 */
	targetInboundSat?: number;
}

export interface IDirectFundingNodeConfig {
	/** Explicitly approved dial target. Requests cannot add peers or override this address. */
	irohPeer?: { pubkey: string; endpointId: string; relayUrl: string };
	/** Which lanes this node runs; every one is on unless switched off. */
	directPeer?: boolean;
	onion?: boolean;
	relay?: boolean;
	/**
	 * Relay direct-funding frames for OTHER nodes. A separate operator opt-in
	 * (BEIGNET_DF_RELAY) because it is work done for strangers, metered but not
	 * free.
	 */
	relayServer?: boolean;
	/** Life of a minted request, capped at a week. */
	requestTtlMs?: number;
	/** The starting policy; a persisted one replaces it on restore. */
	policy?: IDirectFundingPolicy;
}

// ─── Advisor Execution ───

export interface IAutoRebalanceConfig {
	/** Master switch -- MUST be explicitly set to true (default false). */
	enabled?: boolean;
	/** Max routing fees to spend on rebalances per UTC day (default 1000). */
	budgetSatsPerDay?: number;
	/** Local-balance percent below/above which a channel is imbalanced (default 20). */
	minImbalancePct?: number;
	/** Scan interval in ms (default 3_600_000 = 1 hour). */
	intervalMs?: number;
}

export interface IAutoTuneFeesConfig {
	/** Master switch -- MUST be explicitly set to true (default false). */
	enabled?: boolean;
	/** Tune interval AND forwarding observation window in ms (default 6 hours). */
	intervalMs?: number;
	/** Lowest ppm the tuner will ever set (default 1). */
	floorPpm?: number;
	/** Highest ppm the tuner will ever set (default 10_000). */
	ceilPpm?: number;
}

/** Outcome of one circular rebalance (msat values are bigint in the library). */
export interface IRebalanceResult {
	paymentHash: Buffer;
	/** Amount that arrived back on the inbound channel. */
	amountMsat: bigint;
	/** Total routing fee paid for the loop. */
	feeMsat: bigint;
	/** Number of hops in the circular route (including the final hop to us). */
	hops: number;
}

/** One attempted rebalance inside executeRebalanceRecommendations. */
export interface IRebalanceAttempt {
	fromChannelId: string;
	toChannelId: string;
	amountSats: bigint;
	status: 'SUCCEEDED' | 'FAILED' | 'SKIPPED_BUDGET';
	feeMsat?: bigint;
	error?: string;
}

export interface IRebalanceExecutionSummary {
	attempts: IRebalanceAttempt[];
	succeeded: number;
	failed: number;
	skippedBudget: number;
	/**
	 * Fees spent by THIS run in msat. An attempt whose wait timed out counts
	 * at its fee cap, since its HTLC can still settle.
	 */
	feeSpentMsat: bigint;
	/** Remaining fee budget for the current UTC day in msat. */
	budgetRemainingMsat: bigint;
}

/** A keysend has no invoice to re-pay, so a retry replays these instead. */
export interface IKeysendRetrySource {
	options: IKeysendOptions;
	/** Reused so the retry keeps the original payment hash. */
	preimage: Buffer;
}

export interface IPaymentRetryContext {
	/** Fixed across retries. Restarts wait for resolution without auto-retrying. */
	payAll?: IPayAllBudget;
	/** Absent for keysend and BOLT 12, which replay their own sources. */
	invoiceStr?: string;
	keysend?: IKeysendRetrySource;
	/**
	 * A BOLT 12 payment has no invoice string to re-pay, so a retry
	 * re-dispatches the decoded invoice through payBolt12Invoice with the
	 * accumulated channel exclusions.
	 */
	bolt12Invoice?: IBolt12Invoice;
	/**
	 * Index into the invoice's blinded paths used by the current attempt:
	 * bolt12Invoice.paths, or the BOLT 11 invoice's blindedPaths.
	 */
	bolt12PathIndex?: number;
	/**
	 * Indices of those blinded paths whose BLINDED segment failed. Channel
	 * exclusion cannot route around a blinded hop (its SCID is opaque), so
	 * route selection skips these paths entirely and a retry rotates to the
	 * invoice's other paths (BOLT 4: on a failure from a blinded hop the
	 * origin SHOULD use a different blinded path).
	 */
	bolt12ExcludedPathIndices?: Set<number>;
	excludedChannels: Set<string>;
	retryCount: number;
	maxRetries: number;
	/** Fee cap preserved across retries */
	maxFeeMsat?: bigint;
	/** Amount for amount-less invoices, preserved across retries */
	amountMsat?: bigint;
	/**
	 * Height a payee reported when it rejected this payment for being ahead of
	 * us. Scoped to this payment on purpose: it is what one final node claimed,
	 * not the chain's height, so it must not steer unrelated payments.
	 */
	cltvBaseHeightOverride?: number;
	/**
	 * Absolute block height no outgoing HTLC of this payment may expire after
	 * (issue #737): enforced fail-closed on every attempt, retry and MPP part
	 * before the HTLC is added. Preserved across retries.
	 */
	maxCltvExpiryHeight?: number;
	/**
	 * Channel policies this payment's own failures taught us (issue #1056):
	 * the signed channel_update a fee_insufficient, incorrect_cltv_expiry or
	 * amount_below_minimum failure carried, verified against the erring hop
	 * and its outgoing channel. Keyed by SCID plus direction bit
	 * (policyOverrideKey), one per edge, read by this payment's retries and
	 * by nothing else: BOLT 4 lets the origin use such an update for the
	 * same payment and forbids applying it to the network graph (issue
	 * #182). A retry routes over the re-priced channel instead of excluding
	 * it.
	 */
	policyOverrides?: Map<string, IChannelUpdateMessage>;
	/** Caller metadata, carried onto the record every attempt creates. */
	metadata?: Record<string, string>;
}

/** Options-object form of sendPayment's positional arguments. */
export interface ISendPaymentOptions {
	excludedChannels?: Set<string>;
	maxFeeMsat?: bigint;
	/**
	 * Channel policies to route with in place of the graph's, keyed as
	 * IPaymentRetryContext.policyOverrides. Scoped to this payment; the
	 * graph is not touched.
	 */
	policyOverrides?: Map<string, IChannelUpdateMessage>;
	/** Amount for an amount-less invoice. */
	amountMsat?: bigint;
	/**
	 * Absolute block height no outgoing HTLC of this payment (any attempt,
	 * retry or MPP part) may expire after. The route search is bounded by it
	 * and the dispatch gate refuses, before addHtlc, any HTLC whose wire
	 * expiry would exceed it. A submarine swap provider derives it from the
	 * on-chain refund height less its claim margin.
	 */
	maxCltvExpiryHeight?: number;
	/**
	 * Labels stored on the payment record, as setPaymentMetadata stores them.
	 * Refused with an InvalidRequestError, before anything is sent, when they
	 * are too large for the recovery guardians to accept.
	 */
	metadata?: Record<string, string>;
}

export interface ICreateInvoiceOptions {
	amountMsat?: bigint;
	description?: string;
	descriptionHash?: Buffer;
	expiry?: number;
	minFinalCltvExpiry?: number;
	/**
	 * Opaque bytes written as the invoice's BOLT 11 `m` field, with feature
	 * bit 49 (option_payment_metadata). A payer returns them as
	 * payment_metadata in every HTLC's final onion payload, and an HTLC for
	 * this invoice without the same bytes fails with
	 * incorrect_or_unknown_payment_details. At most 639 bytes, the largest
	 * field BOLT 11 can carry; long metadata shortens the routes a payer can
	 * use, since it shares the 1300-byte onion with every hop.
	 */
	paymentMetadata?: Buffer;
	/**
	 * Emit receiver route-blinding blinded paths instead of cleartext routing
	 * hints (BOLT 4 / BOLT 11). Each usable channel becomes a 2-hop blinded path
	 * [peer → us] so payers learn the introduction node (our peer) but not our
	 * node id. NOTE: beignet's encrypted hop data is not yet BOLT 4 TLV, so the
	 * introduction peer must also be a beignet node — interop with LND/CLN as the
	 * introduction node is a follow-up. Falls back to cleartext hints when no
	 * blinded path can be built.
	 */
	useBlindedPaths?: boolean;
	/**
	 * Number of NODES in each generated blinded path, including us (only
	 * meaningful with `useBlindedPaths`). 3 (the default) inserts one real
	 * forwarding node between the introduction node and us when the public
	 * graph offers one — the payer then learns a node TWO hops away from us
	 * instead of our direct peer. Falls back to a 2-node path [peer → us]
	 * per-channel when the graph has no usable candidate. 2 disables the
	 * extension entirely.
	 */
	blindedPathNumHops?: number;
	/**
	 * With `useBlindedPaths`, ALSO emit cleartext BOLT 11 routing hints (tag 3)
	 * for private channels, so a payer that does not understand the non-spec
	 * blinded-paths tag (25) can still route (e.g. CLN/LND paying a private
	 * channel). Off by default: a cleartext hint exposes the node id that
	 * blinding is meant to hide, so this trades that privacy for routability.
	 */
	includeCleartextHintsWithBlinded?: boolean;
	/**
	 * Routing hints the CALLER supplies, emitted alongside the ones built from
	 * our own channels. The case this exists for is JIT receive (issue #594): a
	 * wallet with no channel at all is payable through a hint naming its LSP
	 * and the intercept SCID that LSP minted, which no channel of ours can
	 * produce because the channel does not exist yet.
	 */
	extraRoutingHints?: IRoutingHintHop[][];
	/**
	 * JIT receive, wallet side (issue #595): the opening-fee QUOTE the LSP
	 * returned in its ack. The final hop then accepts HTLCs short of their
	 * onion's amt_to_forward by at most that fee, evaluated against the total
	 * the payment declares and bounded in AGGREGATE across the payment's parts.
	 * Without it the invoice behaves exactly as any other, so this is the one
	 * thing that makes a skimmed JIT delivery settle rather than fail BOLT 4.
	 */
	jitFeeAllowance?: { flatFeeSat: number; feePpm: number };
	/**
	 * Hold invoice: park matching HTLCs instead of settling immediately. The
	 * payment is held until settleHeldHtlc() (reveals the preimage) or
	 * cancelHeldHtlc() (fails it). Underpins async receive and escrow-style flows.
	 */
	hold?: boolean;
	/**
	 * Optional externally-supplied 32-byte payment hash for a hold invoice whose
	 * preimage is held elsewhere (the node never learns it until settle time).
	 * Only honoured together with `hold`. When omitted, the node generates the
	 * preimage/hash itself and can settle without an external preimage.
	 */
	paymentHash?: Buffer;
	/**
	 * Async receive: mark the introduction (LSP) hop of the blinded path with
	 * hold_htlc, so the always-online LSP parks the inbound HTLC until this
	 * (offline) node comes back and releases it. Requires `useBlindedPaths`.
	 */
	asyncHold?: boolean;
	/**
	 * FFOR Variant D voucher invoice (docs/specs/ffor-offline-receive.md sections
	 * 7.3, 7.6): `paymentHash` is the voucher's H_k whose preimage the
	 * settlement peer holds, the invoice is not a hold invoice, and only the
	 * caller's `extraRoutingHints` are emitted (the hint carrying S's fee
	 * terms), never hints built from our own channels. Set by
	 * createFforVoucherInvoice.
	 */
	fforVoucher?: boolean;
	/**
	 * Issue #2098, step 10: an asset invoice, to be paid with asset units
	 * over this node's asset channels through the routing hints its host
	 * gives in `extraRoutingHints`. A build whose
	 * `AUXILIARY_CHANNELS_API.surfaces` names `createInvoice:assetInvoice`
	 * makes such an invoice carry only those hints, never one built from
	 * the node's own channels (a last hop over a channel of the private
	 * splice profile at the fee and CLTV delta of the peer's channel_update,
	 * once it sent one), and offer basic_mpp only where its parts can
	 * be collected: the node collects the parts of an asset payment
	 * (`IAuxiliaryChannelConfig.receiveInParts`), it is no hold invoice, its
	 * hints all end at one peer whose asset channels can hold two HTLCs at
	 * once toward the node, and `inParts` is not false. An object turns it
	 * on; left out, null or false, the invoice is made as any other.
	 * Anything else, a node without asset channels or whose host gives no
	 * `valueIncomingHtlc`, and an asset invoice with blinded paths,
	 * `asyncHold`, `fforVoucher`, a JIT fee allowance, more than 20 hints or
	 * hints that do not lead in over an asset channel are refused with an
	 * `AuxiliaryInvoiceError` before anything is kept. See "What an asset
	 * invoice advertises" in docs/EXTENSIONS.md.
	 */
	assetInvoice?: IAssetInvoiceOptions | null | false;
}

/** The terms of an asset invoice (`ICreateInvoiceOptions.assetInvoice`). */
export interface IAssetInvoiceOptions {
	/**
	 * False for an invoice through a peer that does not forward the parts of
	 * one payment under its quote: the invoice then never offers basic_mpp.
	 * Left out or true, it offers basic_mpp wherever the node can collect
	 * the parts.
	 */
	inParts?: boolean;
}

/**
 * `ordinary`: a channel for bitcoin, as any wallet has it. `final`: one of a
 * wallet that can hold assets, with no asset in it: it waits for its asset, or
 * has given it back. `asset`: one that carries an asset.
 */
export type ChannelKind = 'ordinary' | 'final' | 'asset';

export interface IChannelInfo {
	channelId: Buffer;
	peerPubkey: string;
	state: ChannelState;
	/**
	 * The state the channel was in when a disconnect, or a restart, put it in
	 * AWAITING_REESTABLISH; present exactly while it is there. A consumer
	 * tells a channel still opening from one already open by it while the
	 * peer is away, as the node's own balance does (issue #1899).
	 */
	preReestablishState?: ChannelState;
	localBalanceMsat: bigint;
	/** Balance-based debit ceiling for one new outbound HTLC, including
	 * commitment costs and buffers. Zero while new HTLCs are unavailable.
	 * Routing fees and the route's HTLC limits still apply. */
	spendableOutboundMsat?: bigint;
	remoteBalanceMsat: bigint;
	fundingSatoshis: bigint;
	channelType: Buffer | null;
	fundingTxid?: string;
	/**
	 * Funding output index in fundingTxid; present exactly when fundingTxid
	 * is. With it a consumer holds the full funding outpoint (direct funding
	 * builds its funding-output attestation from it, issue #572).
	 */
	fundingOutputIndex?: number;
	shortChannelId?: string;
	feeratePerKw?: number;
	htlcCount?: number;
	/**
	 * Local balance the channel settles to when its in-flight splice locks.
	 * Present only while a splice is past its point of no return; the live
	 * localBalanceMsat stays pre-splice until splice_locked.
	 */
	pendingSpliceLocalBalanceMsat?: bigint;
	/**
	 * The in-flight splice's transaction id (display byte order, like
	 * fundingTxid). Present exactly when pendingSpliceLocalBalanceMsat is:
	 * the splice is past its point of no return and not yet adopted, so a
	 * wallet can recognise the transaction moving its own coins as this
	 * channel's rather than as a send (issue #1060).
	 */
	pendingSpliceTxid?: string;
	/**
	 * Funding txids this channel ran on before fundingTxid, oldest first
	 * (display byte order), one per adopted splice or asset conversion.
	 * Absent on a channel that has had neither (issue #1060).
	 */
	previousFundingTxids?: string[];
	/**
	 * Funding txids this channel has locked, oldest first (display byte
	 * order): the open's funding once both channel_ready messages crossed,
	 * and the funding of each splice or asset conversion once both
	 * splice_locked messages did (issue #1899). Kept through close, so it
	 * still answers once the channel has closed or while its peer is away. A
	 * force close that adopts a confirmed splice locks nothing.
	 *
	 * Complete for the locks this version recorded. A channel written by an
	 * earlier version is seeded on load with what its stored state proves
	 * (the open's funding, and the current funding of a channel still open),
	 * so an earlier splice lock, or the last funding of a channel closed
	 * before the upgrade, can be missing. Treat a txid that is not listed,
	 * and an absent field, as "not known", not as "never locked".
	 *
	 * A lock is the channel_ready or splice_locked exchange. On a zero-conf
	 * channel that comes before the funding confirms, so a listed txid is not
	 * proof of confirmation.
	 */
	lockedFundingTxids?: string[];
	/**
	 * Whether the channel will accept a NEW HTLC: it can carry traffic right
	 * now (NORMAL, or ECDSA pending-lock mid-splice with pay-during-splice
	 * active) AND its state is provably current.
	 *
	 * This is the sending gate. It is deliberately NOT "can exchange updates":
	 * a channel answering false here can still settle and fail the HTLCs it
	 * already has, and can still negotiate a close.
	 */
	htlcUsable?: boolean;
	/**
	 * The channel was restored from a Recovery Capsule and no
	 * channel_reestablish has proven its state current, so it takes no NEW
	 * HTLCs and is offered to no router or planner (issue #469). Existing
	 * HTLCs still settle; a cooperative close is refused in both directions
	 * unless the operator's acceptStaleStateRisk acknowledgement covers the
	 * negotiation. Present only while the hold stands; it is the reason a
	 * NORMAL channel can report htlcUsable false.
	 *
	 * On a final or an asset channel: its wallet was moved or put back from a
	 * copy of its files, and the peer has not said yet that the state here is
	 * the newest. Until it has, no exit is taken. Then the channel goes on.
	 */
	restoreRecencyUnproven?: boolean;
	/**
	 * The peer's channel_reestablish claimed this channel's state is behind
	 * and showed no proof (issue #907): the channel is ERRORED under the same
	 * hold as restoreRecencyUnproven. No automatic close will broadcast its
	 * commitment, it takes no new HTLCs and is offered to no router or
	 * planner, and the peer is asked to close on every reconnect. The exits
	 * are the peer's close or the operator's acknowledged force close.
	 */
	reestablishRecencyUnproven?: boolean;
	/**
	 * This node could not produce the `your_last_per_commitment_secret` its
	 * own channel_reestablish owes the peer (issue #919): a local storage
	 * fault, and the same hold as the two flags above. The channel is ERRORED,
	 * no automatic close will broadcast its commitment, it takes no new HTLCs
	 * and is offered to no router or planner, and the peer is asked to close
	 * on every reconnect. Permanent: the store cannot recover the secret.
	 */
	reestablishSecretMissing?: boolean;
	/**
	 * The peer has proven at channel_reestablish that it holds the revocation
	 * for this channel's current commitment (issues #905 and #915), so no
	 * broadcast of it is permitted, the operator's own force close included.
	 * The channel takes no new HTLCs and is offered to no router, planner or
	 * routing hint; existing HTLCs still settle. Present on restored and
	 * ordinary channels alike, and only until the peer's retransmission
	 * levels the row; it is, alongside the two holds above, a reason a NORMAL
	 * channel can report htlcUsable false.
	 */
	restoreRevokedRisk?: boolean;
	/**
	 * Neither mempool nor chain can account for this channel's funding and this
	 * node has no broadcast left to answer with, so the channel is quarantined:
	 * it takes no NEW HTLCs and is offered to no router or planner (issue #593).
	 * Existing HTLCs still settle and fail, and a close still negotiates.
	 *
	 * Reversible, and NOT the BOLT 2 forget decision: the channel keeps every
	 * key, commitment and watch, and the flag clears by itself when the funding
	 * is seen again. Present only while the quarantine stands; it is, alongside
	 * restoreRecencyUnproven, the other reason a NORMAL channel can report
	 * htlcUsable false.
	 */
	fundingUnaccounted?: boolean;
	/**
	 * Present exactly when the channel is mid-splice by effective state
	 * (looking through a reconnect): true = pay-through accounting (counted in
	 * the canonical balance at min(live, settle-to)); false = parked (its
	 * settle-to balance lives entirely in the splicing bucket).
	 */
	payThroughSplice?: boolean;
	/**
	 * Splices this channel reverted because an input was spent elsewhere and
	 * the spend confirmed (issue #760), newest last; txids in display order.
	 */
	revertedSplices?: Array<{
		spliceTxid: string;
		conflictTxid: string;
		revertedAt: number;
	}>;
	/**
	 * Present while the channel is held because a zero-conf splice it adopted
	 * at zero confirmations can never confirm: a competing spend of one of
	 * its inputs is six deep (issue #2248). `htlcUsable` is then false and
	 * nothing is sendable; `state` is unchanged. See IFundingConflictInfo.
	 */
	fundingConflict?: IFundingConflictInfo;
	/** Reserve we must maintain (set by remote peer), in msat */
	localReserveMsat?: bigint;
	localReserveWaived?: boolean;
	remoteReserveWaived?: boolean;
	isOpener?: boolean;
	/** Reserve remote must maintain (set by us), in msat */
	remoteReserveMsat?: bigint;
	/** Whether this channel is private (unannounced) */
	isPrivate?: boolean;
	/** Effective routing policy (per-channel override or node defaults) */
	feeBaseMsat?: number;
	feeProportionalMillionths?: number;
	cltvExpiryDelta?: number;
	htlcMinimumMsat?: bigint;
	htlcMaximumMsat?: bigint;
	/**
	 * Close progress, present for channels that are closing or closed
	 * (SHUTTING_DOWN, NEGOTIATING_CLOSING, CLOSED, FORCE_CLOSED, and ERRORED
	 * with an on-chain funding output).
	 */
	closeStatus?: ICloseStatus;
	/** Of which kind the channel is: see `ChannelKind`. */
	kind?: ChannelKind;
	/** See `ChannelInfo.assetIds` of the daemon. */
	assetIds?: string[];
	/**
	 * True on an asset channel, and absent on every other channel. The
	 * bitcoin on an asset channel only carries its asset outputs: it is not
	 * spendable or receivable as bitcoin over Lightning, and no total that a
	 * spending or receiving decision is made from counts it. The asset side
	 * is read with `getAuxiliaryChannelInfo`.
	 */
	auxiliary?: true;
	/**
	 * A final channel's asset conversion status (#2151 E1b), absent while it
	 * has no conversion attempt. It names the newest attempt only, and the
	 * current type is `channelType`.
	 */
	conversion?: IConversionStatus;
	/**
	 * Under mainnet's rules, what the way out of a final channel waits for:
	 * from the request for this side's exit, or from the peer's commitment in
	 * the mempool, until a block has the close. `since` is in ms since the
	 * epoch, of this run. docs/CLOSING-ON-CHAIN.md says what each word means
	 * for a person. The word `peer` comes before that, and under any rules.
	 */
	exit?: IFinalExitWait;
	/**
	 * Since when (ms since the epoch, of this run) no read of the channel's
	 * funding has an answer: on a final channel under mainnet's rules, and on
	 * an ordinary one from the third read on. Absent while one has, and once a
	 * block has the close.
	 */
	fundingUnreadSince?: number;
	/**
	 * This node's data of a final channel is older than its peer's, as after a
	 * disk was put back to an earlier day (#2434). It signs nothing more on the
	 * channel, and only the peer can close it. The two balances are not known:
	 * they read 0. It stays after the close, whose `closeStatus.outputs` say
	 * what comes home.
	 */
	localDataLoss?: true;
	/**
	 * What a splice of a final channel waits for once a side has signed it for
	 * release or, on an asset channel, once both wallets have signed the asset's
	 * part, and since when (ms since the epoch, of this run). Until both sides
	 * have signed it for release, the channel takes no payment. The README of the
	 * CLI says what each word means for a person.
	 */
	spliceWait?: ISpliceWait;
}

/**
 * How a channel's close is progressing, derived from persisted channel state
 * and the chain monitor's classified commitment spend.
 */
export interface ICloseStatus {
	/** Who published (or is negotiating) the close. */
	closer: 'local' | 'remote' | 'cooperative' | 'unknown';
	/**
	 * Why WE closed: 'user' for an API-initiated close, otherwise the
	 * automatic close code (e.g. REESTABLISH_TIMEOUT_FORCE_CLOSED). Absent
	 * for a close the peer initiated.
	 */
	reason?: string;
	/** Txid (display byte order) of the commitment or mutual close, when known. */
	closingTxid?: string;
	/**
	 * Whether the daemon believes the close tx reached the network: the last
	 * broadcast attempt succeeded or the spend was observed on chain.
	 */
	broadcast: boolean;
	/** Block height the close confirmed at; 0 while unconfirmed. */
	confirmationHeight: number;
	/**
	 * On-chain resolution progress: 'pending' until the close tx confirms,
	 * 'sweeping' while outputs are being swept and/or the close waits out its
	 * anti-reorg depth, 'resolved' once every output is irrevocably settled.
	 */
	resolution: 'pending' | 'sweeping' | 'resolved';
	/**
	 * Height at which the to_local CSV matures and our main balance becomes
	 * spendable. Only present for our own force close once computable.
	 */
	fundsAvailableHeight?: number;
	/**
	 * Of a final channel only, as the three below: the transaction that closed it
	 * is an asset channel's. The channel's own `auxiliary` is its current type,
	 * and a close in the middle of a switch can be of the other one.
	 */
	auxiliary?: true;
	/**
	 * The outputs of the close that are this side's, or may become it, each at
	 * the place where it is now. One that the peer took in a block is not in the
	 * list any more. Absent before the close is seen, and where this side cannot
	 * tell what is on it.
	 */
	outputs?: IFinalCloseOutput[];
	/**
	 * How many payments were open on the close, at least, that this side's older
	 * data cannot tell (`IChannelInfo.localDataLoss`). Nothing looks after them.
	 * Absent where there is none.
	 */
	unknownPayments?: number;
	/**
	 * Always there on a final channel, and absent on every other: nothing more
	 * is to come of the close. True once every output is settled and all of it
	 * is 6 blocks deep. A reorganisation takes it back, and so does the preimage
	 * of a payment that this side did not have at its expiry.
	 */
	over?: boolean;
}

// ─── Channel Routing Policy ───

/**
 * Partial per-channel routing-policy override. Unset fields fall back to the
 * node-wide defaults (forwardingFeeBaseMsat / forwardingFeePropMillionths /
 * forwardingCltvDelta) and the channel's negotiated htlc_minimum_msat /
 * capacity-capped max_htlc_value_in_flight_msat.
 */
/**
 * Where one forward ended up when placed onto an outgoing channel:
 * `forwarded` (the outgoing add left), `held` (the outgoing channel refused
 * it and the JIT engine took it for a splice, after which the engine alone
 * forwards or fails it), `refused` (refused, and the refund is the caller's
 * or the engine's to carry, as the caller chose).
 */
export type ForwardPlacement = 'forwarded' | 'held' | 'refused';

export interface IChannelPolicyUpdate {
	feeBaseMsat?: number;
	feeProportionalMillionths?: number;
	cltvExpiryDelta?: number;
	htlcMinimumMsat?: bigint;
	htlcMaximumMsat?: bigint;
}

/** Effective routing policy for a channel plus where each value came from. */
export interface IChannelPolicy {
	feeBaseMsat: number;
	feeProportionalMillionths: number;
	cltvExpiryDelta: number;
	htlcMinimumMsat: bigint;
	htlcMaximumMsat: bigint;
	/** 'override' when a per-channel override is set, 'default' otherwise */
	source: 'override' | 'default';
}

export interface INodeInfo {
	nodeId: string;
	network: Network;
	/**
	 * Every known channel row, including CLOSED/FORCE_CLOSED ones (kept for
	 * history). Use openChannelCount for the number of operating channels.
	 */
	channelCount: number;
	/** Channels not in a terminal state (CLOSED, FORCE_CLOSED, ERRORED). */
	openChannelCount: number;
	peerCount: number;
	networkingEnabled: boolean;
	alias?: string;
	/** Async receive service metrics (issue #709); always present, `enabled: false` when off. */
	asyncReceiveService: import('../async-payments/types').IAsyncReceiveServiceMetrics;
}

/**
 * A `node:error` payload. Listeners receive `ILightningError<NodeErrorCode>`,
 * so a switch over `code` can be exhaustive. The parameter defaults to string
 * for one minor release, so code that builds an ILightningError of its own
 * keeps compiling; the default becomes NodeErrorCode after that.
 */
export interface ILightningError<C extends string = string> {
	code: C;
	channelId?: Buffer;
	message: string;
	timestamp: number;
	/**
	 * The transaction a broadcast error is about (display byte order), when
	 * the watcher could name it (issue #1062). Carried by BROADCAST_FAILED,
	 * BROADCAST_PERMANENT_FAILURE and SPLICE_BROADCAST_REFUSED.
	 */
	txid?: string;
	/**
	 * True when the node itself still holds this transaction and re-sends
	 * it on every block (a pending funding, an in-flight or adopted but
	 * unconfirmed splice), so the watcher's own queue giving up on it is not
	 * the end of the attempt. False when that queue was the only driver (a
	 * close, a sweep) or the transaction is not one this node tracks.
	 */
	retained?: boolean;
	/**
	 * Why the channel refused, on CHANNEL_ERROR, CLOSE_CHANNEL_FAILED and
	 * UPDATE_FEE_FAILED when the refusing arm said so. Absent on refusals not
	 * yet classified.
	 */
	channelErrorCode?: ChannelErrorCode;
}

export interface IPaymentPart {
	partIndex: number;
	channelId: Buffer;
	htlcId: bigint;
	/** The part's onion amt_to_forward, which the set accumulates toward its total. */
	amountMsat: bigint;
	/** The committed HTLC's value: what settling this part credits. */
	htlcAmountMsat: bigint;
	status: PaymentStatus;
}

export interface IPendingMppPayment {
	/**
	 * Absent for blinded-final (BOLT 12) parts, which carry no payment_data:
	 * their per-part authenticity is the blinded path_id check instead.
	 */
	paymentSecret?: Buffer;
	totalMsat: bigint;
	receivedParts: IPaymentPart[];
	createdAt: number;
}

export interface IMultiPathRoute {
	parts: IRoute[];
	totalAmountMsat: bigint;
	totalFeeMsat: bigint;
}

export interface IOutboundMppPart {
	route: IRoute;
	channelId: Buffer;
	htlcId: bigint;
	amountMsat: bigint;
	status: PaymentStatus;
	/**
	 * This part's own onion shared secrets. Every part is a distinct onion,
	 * so a returned failure can only be decrypted (and its culpable hop
	 * attributed) with the secrets of the part it came back on.
	 */
	sharedSecrets: Buffer[];
}

/**
 * Why a channel is held on an adopted zero-conf splice that can never confirm
 * (issue #2248, IChannelInfo.fundingConflict). Txids in display order.
 */
export interface IFundingConflictInfo {
	/** The held splice: the earliest dead one, its output the channel's funding or an ancestor of it. */
	spliceTxid: string;
	/** The confirmed transaction that spent one of its inputs. */
	conflictTxid: string;
	/** The splice input it spent. */
	inputIndex: number;
	/** The height of the block holding it. */
	height: number;
	/** The funding the held splice spent, absent only for a row that names none. */
	previousFundingTxid?: string;
	previousFundingOutputIndex?: number;
	/** The channel is already force closed by a commitment on a dead splice's output, which can never confirm. */
	closeOnSplice?: true;
	/**
	 * The exit this node can take on its own. `'earlier-funding-close'`:
	 * our commitment on the funding the held splice spent is provably safe
	 * to publish (our commitment number is still the adoption's and the
	 * peer's signatures kept then cover it), and every force close of the
	 * channel publishes it there. `'none'` otherwise, with what blocks it in
	 * `exitBlockedBy`.
	 */
	exit: 'none' | 'earlier-funding-close';
	exitBlockedBy?: string;
}

export interface ILightningBalance {
	localBalanceMsat: bigint;
	remoteBalanceMsat: bigint;
	unsettledBalanceMsat: bigint;
	/**
	 * The bitcoin on this node's side of its open asset channels, present
	 * only when it has one. It carries asset outputs and is not sent over
	 * Lightning as a payment of its own, so it is in none of the figures
	 * above. It grows by the bitcoin of an HTLC without units that the
	 * host values on an asset channel (an ordinary payment the peer sent
	 * over that channel, see "A plain HTLC on an asset channel" in
	 * docs/EXTENSIONS.md), and leaves as the carriers of the node's asset
	 * HTLCs or at a close of the channel.
	 */
	auxiliaryBalanceMsat?: bigint;
	/**
	 * Our side of the channels held on an adopted zero-conf splice that can
	 * never confirm (issue #2248), present only when one is held. Each is out
	 * of the three figures above: its balance is on a funding the chain
	 * cannot take. Counted on the funding the dead splice spent, the live
	 * balance plus the offsets the adoption kept, the lower side for a
	 * splice-in, whose other coins come back on chain as their pledges lapse.
	 */
	conflictedBalanceMsat?: bigint;
	/**
	 * Set when a held channel kept no offsets (its splice was adopted before
	 * they were kept): its figure is then the live balance, which still
	 * counts what the splice moved.
	 */
	conflictedBalanceIncludesSplice?: true;
}

/**
 * Everything needed to place one forward onto an outgoing channel, carried as
 * a record so the forward can happen LATER than the HTLC that asked for it:
 * after an async-payment release, or onto a channel that did not exist when
 * the HTLC arrived (JIT receive). `forwardAmountMsat` is deliberately mutable
 * so an LSP can deduct an agreed opening fee before the add.
 */
export interface IForwardablePart {
	inChannelId: Buffer;
	inHtlcId: bigint;
	paymentHash: Buffer;
	forwardAmountMsat: bigint;
	/** Agreed JIT fee deducted from this part, announced to its recipient. */
	skimmedFeeMsat?: bigint;
	/**
	 * The inbound HTLC's value (msat), i.e. `forwardAmountMsat` plus whatever
	 * routing fee the sender paid this hop. Recorded by the forwarding path
	 * so a JIT hold can check each part's principal and any hop opening fee.
	 * JIT refuses parts without a recorded inbound amount in every fee mode.
	 */
	incomingAmountMsat?: bigint;
	forwardCltv: number;
	/** The INBOUND leg's expiry: the deadline every hold is bounded by. */
	incomingCltvExpiry: number;
	nextPacket: {
		version: number;
		ephemeralKey: Buffer;
		routingInfo: Buffer;
		hmac: Buffer;
	};
	nextBlindingPoint?: Buffer;
	/**
	 * Fail the inbound leg upstream, blinded-safe (see handleForwardHtlc).
	 * Returns false when the channel could not carry the failure (it is
	 * reestablishing, say), which a holder must treat as an obligation it
	 * still owes rather than as a resolution.
	 */
	failIncoming: (failureCode: number) => boolean;
}

export interface ICreateInvoiceResult {
	bolt11: string;
	paymentHash: Buffer;
	paymentSecret: Buffer;
}

export interface IOutboundMppState {
	paymentHash: Buffer;
	totalMsat: bigint;
	parts: IOutboundMppPart[];
	createdAt: number;
	/**
	 * Set once every part has been dispatched. In a synchronous transport a
	 * part can fail back while later parts are still being sent; the state
	 * must not be dropped until dispatch has finished AND every part has
	 * resolved, or the late parts' failures lose their decryption context.
	 */
	dispatchComplete?: boolean;
}

// ─── Swap provider foundations (issue #737, phase 2) ───

export interface ISwapNodeConfig {
	enabled?: boolean;
	exposure?: Partial<ISwapExposurePolicy>;
	confirmations?: Partial<ISwapConfirmationPolicy>;
	/** Reverse swap provider fee terms (issue #737). */
	fee?: { flatFeeSat?: bigint; feePpm?: number };
	/** Reverse swap provider timing and fee policy. */
	timeouts?: {
		refundDeltaBlocks?: number;
		minRefundDeltaBlocks?: number;
		maxRefundDeltaBlocks?: number;
		fundingSafetyBlocks?: number;
		resolutionSafetyBlocks?: number;
		invoiceExpirySeconds?: number;
		maxFeeRateSatPerVbyte?: number;
		refundBumpIntervalBlocks?: number;
		maxFundingAttempts?: number;
		maxCreatedPerPeer?: number;
		/** Unpaid reverse swaps across every peer (default 64). */
		maxUnpaidSwaps?: number;
	};
	/**
	 * The submarine direction (on-chain to Lightning, issue #743): off by
	 * default. The fee terms, exposure caps and confirmation policy above
	 * apply to both directions; these are the direction's own margins.
	 */
	submarine?: {
		enabled?: boolean;
		refundDeltaBlocks?: number;
		minRefundDeltaBlocks?: number;
		maxRefundDeltaBlocks?: number;
		/** Blocks between the last outgoing HTLC expiry and the refund height. */
		claimSafetyBlocks?: number;
		resolutionSafetyBlocks?: number;
		/** Route headroom reserved at admission above the invoice's final CLTV. */
		routeCltvBudgetBlocks?: number;
		/** Routing fee this node spends, per million of the invoice. */
		paymentMaxFeePpm?: number;
		claimBumpIntervalBlocks?: number;
		minInvoiceExpirySeconds?: number;
		/** Swaps nothing has been paid for yet, across every peer (default 64). */
		maxUnpaidSwaps?: number;
	};
	/**
	 * A chain view for the provider that wins over the node's chain backend.
	 * A test seam: interop nodes have no chain watcher, and a test hands the
	 * engine a Bitcoin Core backed source instead.
	 */
	chainSource?: ISwapChainSource;
}

// ─── Outgoing payment resolution (issue #737, swap provider phase 2) ───

export type OutgoingHtlcState =
	| 'offered'
	| 'fulfilled'
	| 'failed'
	| 'onchain-pending'
	| 'onchain-resolved';

/** One offered HTLC of an outgoing payment, across every attempt and part. */
export interface IOutgoingHtlcView {
	channelId: Buffer;
	htlcId: bigint;
	amountMsat: bigint;
	cltvExpiry: number;
	state: OutgoingHtlcState;
	/** No further outcome is possible for this HTLC. */
	terminal: boolean;
}

/**
 * What an outgoing payment's HTLCs have actually done, as opposed to what its
 * record says. A wall-clock failPayment marks the record FAILED while the
 * HTLCs it sent are still live; `resolved` stays false until every one of
 * them is terminal, whatever the record's status.
 */
export interface IOutgoingPaymentResolution {
	paymentHash: Buffer;
	/** The payment record's status, or null when there is no record. */
	status: PaymentStatus | null;
	htlcs: IOutgoingHtlcView[];
	/** status !== PENDING and every HTLC terminal. */
	resolved: boolean;
	/**
	 * Maximum cltvExpiry over the non-terminal HTLCs, null when none: the
	 * live "latest outgoing HTLC expiry" a submarine admission must respect.
	 */
	latestOutstandingExpiry: number | null;
	/** The preimage, from whichever source revealed it, when known. */
	preimage?: Buffer;
	/**
	 * Set while the record is PENDING and marked unresolved: an HTLC of it
	 * is on a channel a capsule restore left out, so no view of it is here
	 * and `resolved` never turns true. Counts as an HTLC in flight.
	 */
	unresolved?: import('./payment-types').IPaymentUnresolved;
}

/**
 * A wait on an outgoing payment that this wallet cannot resolve: an HTLC
 * of it is on a channel a capsule restore left out. Carries the mark of the
 * record and the view the wait began with.
 */
export class PaymentUnresolvedError extends CodedError<'PAYMENT_UNRESOLVED'> {
	/** The payment, as payment hash hex. */
	readonly paymentHash: string;
	readonly unresolved: import('./payment-types').IPaymentUnresolved;
	readonly resolution?: IOutgoingPaymentResolution;

	constructor(
		paymentHash: Buffer,
		unresolved: import('./payment-types').IPaymentUnresolved,
		resolution?: IOutgoingPaymentResolution
	) {
		super(
			'PAYMENT_UNRESOLVED',
			`Payment ${paymentHash.toString('hex')} cannot be resolved by this ` +
				`wallet: it has an HTLC on a channel a restore left out ` +
				`(${unresolved.channelIds.join(', ')})`
		);
		this.name = 'PaymentUnresolvedError';
		this.paymentHash = paymentHash.toString('hex');
		this.unresolved = unresolved;
		if (resolution !== undefined) this.resolution = resolution;
	}
}

/** Payload of 'payment:htlc-resolved'. */
export interface IPaymentHtlcResolvedEvent {
	paymentHash: Buffer;
	channelId: Buffer;
	htlcId: bigint;
	state: OutgoingHtlcState;
}

/** Payload of 'payment:preimage'. */
export interface IPaymentPreimageEvent {
	paymentHash: Buffer;
	preimage: Buffer;
	/** An update_fulfill_htlc from the peer, or an on-chain claim. */
	source: 'htlc' | 'onchain';
}

// ─── Hold invoice inspection (issue #737, swap provider phase 2) ───

export type HoldInvoiceState = 'OPEN' | 'ACCEPTED' | 'SETTLED' | 'CANCELLED';

/**
 * Why a hold invoice was cancelled: the per-block CLTV sweeper
 * (`expiry-scan`, a parked part came within HELD_HTLC_EXPIRY_MARGIN of its
 * expiry) or an explicit cancelHeldHtlc / cancelHoldInvoice call (`api`).
 */
export type HoldCancelReason = 'expiry-scan' | 'api';

/**
 * One parked part of a hold invoice, shaped so it satisfies the swap
 * admission validators' ICommittedSwapHtlc directly. `committed` is
 * re-derived from the channel's own HTLC entry on every snapshot; the parked
 * map is an index, not proof.
 */
export interface IHeldInvoicePart {
	/** `${channelIdHex}:${htlcId}`, the unique local identity of the part. */
	id: string;
	channelId: Buffer;
	htlcId: bigint;
	paymentHash: Buffer;
	amountMsat: bigint;
	/** Absolute expiry from the channel's received-HTLC entry, never the parked copy. */
	cltvExpiry: number;
	/** The channel holds this HTLC in COMMITTED state right now. */
	committed: boolean;
}

/**
 * Point-in-time view of a hold invoice's committed MPP set. A swap engine
 * must fund only when `complete` is true; a single 'htlc:held' event never
 * establishes that the whole amount is committed.
 */
export interface IHeldInvoiceSnapshot {
	paymentHash: Buffer;
	state: HoldInvoiceState;
	currentHeight: number;
	parts: IHeldInvoicePart[];
	/** Sum over parts with committed === true. */
	committedMsat: bigint;
	/** The invoice's declared amount; undefined for an amount-less hold invoice. */
	expectedAmountMsat?: bigint;
	/** expectedAmountMsat defined, every part committed, committedMsat === expected. */
	complete: boolean;
	/** Minimum cltvExpiry over committed parts; null with no committed part. */
	earliestExpiry: number | null;
	/** HELD_HTLC_EXPIRY_MARGIN: the node's actual early-cancel margin in blocks. */
	cancelMarginBlocks: number;
	/** earliestExpiry - cancelMarginBlocks: the first height the sweeper cancels at. */
	cancelHeight: number | null;
}

/**
 * Payload of the 'hold:accepted' and 'hold:settled' node events (issue #746):
 * uses the field names of listHoldInvoices(). The amount and count describe
 * the parked set the transition acted on, even after settlement clears it.
 * Acceptance can represent a partial MPP payment. Compare heldAmountMsat
 * against the full expected amount before committing funds.
 */
export interface IHoldInvoiceStateEvent {
	paymentHash: Buffer;
	state: HoldInvoiceState;
	heldAmountMsat: bigint;
	htlcCount: number;
	/** The final-CLTV delta the invoice advertised and the final hop enforces. */
	minFinalCltvExpiry: number;
	/**
	 * The realised expiry of the set the transition acted on (issue #770):
	 * the earliest cltv_expiry over its parts, the sweeper's cancel margin and
	 * the first height it cancels at. Null with no part in the set.
	 */
	earliestExpiry: number | null;
	cancelMarginBlocks: number;
	cancelHeight: number | null;
	/**
	 * Asset channels (issue #2093): true when a part of the set the
	 * transition acted on is an HTLC that holds units, and absent on every
	 * other. heldAmountMsat is then what the node has for those HTLCs.
	 */
	auxiliary?: true;
}

/** Payload of the 'hold:cancelled' node event. */
export interface IHoldCancelledEvent {
	paymentHash: Buffer;
	reason: HoldCancelReason;
	htlcsFailed: number;
	/** Msat of the parts failed back; 0 when nothing was parked yet. */
	heldAmountMsat: bigint;
	minFinalCltvExpiry: number;
	/** The realised expiry of the set failed back; null when nothing was parked. */
	earliestExpiry: number | null;
	cancelMarginBlocks: number;
	cancelHeight: number | null;
	/** Asset channels: true when a part failed back held units; absent otherwise. */
	auxiliary?: true;
}

// ─── Typed Payment Errors ───

export enum LightningErrorCode {
	PAY_ALL_REVIEW_EXPIRED = 'PAY_ALL_REVIEW_EXPIRED',
	PAY_ALL_REMAINDER = 'PAY_ALL_REMAINDER',
	PAY_ALL_BUDGET_MISMATCH = 'PAY_ALL_BUDGET_MISMATCH',
	NO_ROUTE = 'NO_ROUTE',
	DUPLICATE_PAYMENT = 'DUPLICATE_PAYMENT',
	NO_CHANNEL_TO_HOP = 'NO_CHANNEL_TO_HOP',
	FEE_EXCEEDS_MAX = 'FEE_EXCEEDS_MAX',
	MISSING_AMOUNT = 'MISSING_AMOUNT',
	INVALID_INVOICE = 'INVALID_INVOICE',
	INVOICE_EXPIRED = 'INVOICE_EXPIRED',
	INVALID_KEYSEND = 'INVALID_KEYSEND',
	/** An HTLC would expire past the payment's maxCltvExpiryHeight. */
	CLTV_EXCEEDS_MAX = 'CLTV_EXCEEDS_MAX'
}

export interface IKeysendOptions {
	/** 33-byte compressed public key of the destination node */
	destination: Buffer;
	/** Amount to send in millisatoshis */
	amountMsat: bigint;
	/** Maximum fee in millisatoshis (optional) */
	maxFeeMsat?: bigint;
	/** Additional custom TLV records to include in the onion (optional) */
	customRecords?: Map<number, Buffer>;
	/** Payment metadata (optional) */
	metadata?: Record<string, string>;
	/**
	 * The 32-byte preimage to pay under (optional; a fresh random one by
	 * default). A caller that must record the payment hash before the HTLC
	 * goes out picks it. One whose hash was already paid or is in flight is
	 * refused with DUPLICATE_PAYMENT.
	 */
	preimage?: Buffer;
}

/**
 * Typed error for Lightning payment failures.
 * Extends Error for backward compatibility with existing catch blocks.
 */
export class LightningPaymentError extends CodedError<LightningErrorCode> {
	constructor(code: LightningErrorCode, message: string) {
		super(code, message);
		this.name = 'LightningPaymentError';
	}
}

/**
 * waitForPayment giving up before the payment resolved. An HTLC it sent can
 * still be out, and still settle. rebalanceChannel also throws it for a
 * payment cancelled while its HTLC is out.
 */
export class PaymentWaitTimeoutError extends Error {}

/**
 * A request refused for the caller's own arguments: as written it cannot be
 * served, whatever the node's state. Extends Error so existing catch blocks and
 * message assertions keep working, and gives the CLI layer one thing to key on:
 * it maps any of these to a BeignetError INVALID_PARAMS so the daemon answers
 * 400 carrying the message, instead of scrubbing an untyped throw to a generic
 * 500 (issue #464). Node faults stay untyped on purpose, so they keep scrubbing.
 *
 * Subclassed per surface so a caller can still tell an open from a splice from
 * a dial; catch the base when the distinction does not matter.
 */
export class InvalidRequestError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'InvalidRequestError';
	}
}

/** Why an asset payment, or a payment over an asset channel, was refused. */
export type AuxiliaryPaymentErrorCode =
	/** The asset side of the payment is malformed. */
	| 'ASSET_PAYMENT_INVALID'
	/** The named channel is not an asset channel to the route's first hop. */
	| 'ASSET_PAYMENT_CHANNEL_MISMATCH'
	/** A further attempt of an asset payment did not name its asset channel. */
	| 'ASSET_PAYMENT_ROUTE_REQUIRED'
	/** The payment asks for something an asset payment cannot do. */
	| 'ASSET_PAYMENT_UNSUPPORTED'
	/** The channel's next HTLC id is no longer the one the payment was prepared for. Nothing was sent. */
	| 'ASSET_PAYMENT_CIRCUIT_CHANGED'
	/** The payment could not be recorded. Nothing was sent. */
	| 'ASSET_PAYMENT_NOT_RECORDED'
	/** An ordinary payment was directed over an asset channel. */
	| 'ASSET_CHANNEL_NEEDS_ASSET_PAYMENT'
	/** The gate set on the node (setAuxiliaryPaymentGate) refused the payment. Nothing was sent. */
	| 'ASSET_PAYMENT_REFUSED'
	/** The channel holds more outcomes its host has not taken (onHtlcResolved) than it keeps. Nothing was sent. */
	| 'ASSET_OUTCOMES_UNDELIVERED'
	/** This node already has as many asset HTLCs of its own open on the channel as it offers at once (IAuxiliaryChannelConfig.maxHtlcs, 8 by default). Nothing was sent. */
	| 'ASSET_HTLC_LIMIT_REACHED'
	/** Issue #2098, step 9: the channel did not take the asset HTLC of a payment sent by a host that sets sendInParts, by its own checks or its provider's. Nothing of it was sent, and it is not in the payment's record. */
	| 'ASSET_HTLC_NOT_ADMITTED';

/** A gate's refusal that names its own stable reason beside the sentence. */
export interface IAuxiliaryPaymentRefusal {
	/** The gate's own code for the refusal, for a caller to branch on. */
	reason: string;
	message: string;
}

/**
 * Judges an outgoing asset payment before anything of it is recorded or
 * sent: undefined lets it through, a string is the reason it is refused,
 * and an IAuxiliaryPaymentRefusal is that with the gate's own stable code,
 * which the refusal then carries as `AuxiliaryPaymentError.reason`.
 */
export type AuxiliaryPaymentGate = (payment: {
	paymentHash: Buffer;
	/** The asset channel the payment leaves over. */
	channelId: Buffer;
	/** What the payment is worth at its destination, as the route carries it. */
	amountMsat: bigint;
	/** The bitcoin its HTLC carries on the wire. */
	wireAmountMsat: bigint;
	/**
	 * What the route asks its first hop to carry: the payment's worth and
	 * every routing fee, which is what leaves this node for it.
	 */
	routeAmountMsat: bigint;
	/**
	 * Issue #2098, step 9: for an HTLC sent by a host that sets
	 * `sendInParts`, the total the payment declares (equal to `amountMsat`
	 * for a payment of one HTLC) and the id the HTLC will take on its
	 * channel. The gate is then asked last, after every check of the node's
	 * own, so that what it lets through is sent unless the channel refuses
	 * it at the add. Absent for an HTLC sent otherwise.
	 */
	totalMsat?: bigint;
	htlcId?: bigint;
	/** Present where the node pays itself: what it gives comes back in, less the fees. */
	toItself?: true;
}) => string | IAuxiliaryPaymentRefusal | undefined;

/**
 * Issue #2098, step 7: a forward with an asset leg as the gate set on the
 * node (setAuxiliaryForwardGate) judges it. Every field is a copy.
 */
export interface IAuxiliaryGatedForward {
	paymentHash: Buffer;
	/**
	 * The next hop the onion names: for a forward by a quote, the short
	 * channel id the host claimed for it.
	 */
	shortChannelId: Buffer;
	/** The HTLC the forward came in on, irrevocably committed on its channel. */
	incoming: {
		channelId: Buffer;
		peerPubkey: string;
		htlcId: bigint;
		/** The bitcoin it carries on the wire: for an asset leg, its carrier. */
		wireAmountMsat: bigint;
		/** The units it carries: an asset leg only. */
		auxiliaryAmount?: bigint;
		/**
		 * What it is worth: the host's value of an asset leg
		 * (incomingValueMsat), the amount of a bitcoin leg.
		 */
		valueMsat: bigint;
		/** It came in on an asset channel. */
		auxiliaryChannel: boolean;
	};
	/**
	 * The HTLC the node is about to offer. Its units are not given: the
	 * provider reads them from the records the host made, at the add.
	 */
	outgoing: {
		channelId: Buffer;
		peerPubkey: string;
		/** The bitcoin it is to carry on the wire: for an asset leg, the carrier the host made. */
		wireAmountMsat: bigint;
		/** What it is worth: the amount the onion asks the node to forward. */
		amountMsat: bigint;
		/** It leaves over an asset channel. */
		auxiliaryChannel: boolean;
	};
	/**
	 * The node's fee: what the incoming leg is worth less the amount it
	 * forwards, at or above the outgoing channel's by the node's own check.
	 */
	feeMsat: bigint;
}

/** A forward gate's refusal that names its own stable reason beside the sentence. */
export type IAuxiliaryForwardRefusal = IAuxiliaryPaymentRefusal;

/**
 * Issue #2098, step 7: judges a forward with an asset leg after its host's
 * terms are read and the node's own checks before the add have passed, and
 * before anything of it is offered or linked. Undefined lets it through, a
 * string is the reason it is refused, and an IAuxiliaryForwardRefusal is
 * that with the gate's own stable code. A gate that throws, or answers with
 * a promise, refuses. It is synchronous and must not act on the node: it
 * runs between the node's look at its fee coins and the add. The checks of
 * the outgoing channel at the add come after it, so a forward it lets
 * through may still be refused there.
 */
export type AuxiliaryForwardGate = (
	forward: IAuxiliaryGatedForward
) => string | IAuxiliaryForwardRefusal | undefined;

/**
 * An asset payment refused before anything left this node, or an ordinary
 * payment refused because its route leaves over an asset channel. Carries
 * the reason as a code and the channel it concerns.
 */
export class AuxiliaryPaymentError extends CodedError<AuxiliaryPaymentErrorCode> {
	/** The asset channel the refusal concerns, as channel id hex. */
	readonly channelId: string;
	/**
	 * With ASSET_PAYMENT_REFUSED, the refusing gate's own stable code for
	 * it, when the gate gave one.
	 */
	readonly reason?: string;

	constructor(
		code: AuxiliaryPaymentErrorCode,
		channelId: Buffer | string,
		message: string,
		reason?: string
	) {
		const hex = Buffer.isBuffer(channelId)
			? channelId.toString('hex')
			: channelId;
		super(code, `${message} (channel ${hex})`);
		this.name = 'AuxiliaryPaymentError';
		this.channelId = hex;
		if (reason !== undefined) this.reason = reason;
	}
}

/** Why an asset invoice (`ICreateInvoiceOptions.assetInvoice`) was refused. */
export type AuxiliaryInvoiceErrorCode =
	/** The node makes no such invoice, or not with the option named. */
	| 'ASSET_INVOICE_UNSUPPORTED'
	/** The terms or the routing hints of the asset invoice are malformed, or the hints do not lead in over an asset channel of the node. */
	| 'ASSET_INVOICE_INVALID';

/**
 * Issue #2098, step 10: an asset invoice was refused before anything was
 * kept: no preimage, payment secret, hold mark or record.
 */
export class AuxiliaryInvoiceError extends CodedError<AuxiliaryInvoiceErrorCode> {
	/** The option of createInvoice the refusal concerns. */
	readonly option: string;

	constructor(
		code: AuxiliaryInvoiceErrorCode,
		option: string,
		message: string
	) {
		super(code, `${message} (${option})`);
		this.name = 'AuxiliaryInvoiceError';
		this.option = option;
	}
}

/** What sendPaymentToRoute takes beyond its positional arguments. */
export interface ISendToRouteOptions {
	/**
	 * The asset side of the payment. The HTLC leaves over this asset channel
	 * carrying these records and this much bitcoin, while the route and the
	 * onion keep the amounts the payment is worth. Never retried by the
	 * node: each attempt names its channel and brings its own records.
	 *
	 * Issue #2098, step 9: for a host that sets
	 * `IAuxiliaryChannelConfig.sendInParts`, a call whose total is above
	 * what its route's final hop receives is a part of the payment. Each
	 * part is its own call, over an asset channel of the peer of the
	 * payment's first HTLC, declaring the same total, with records and a
	 * carrier of its own; the values of the parts out never come to more
	 * than the total. A part the channel refuses at its add is thrown as
	 * ASSET_HTLC_NOT_ADMITTED.
	 */
	assetPayment?: IAuxiliaryPayment;
	/**
	 * The payment is for an invoice of this node itself: it leaves over one
	 * channel and comes back over another, and who is between may trade on the
	 * way, units for bitcoin or the other way round. One HTLC, of an open
	 * invoice that nobody has paid, over a route that ends here. Its record
	 * has both ways in `itself`, and it ends with `payment:itself` or
	 * `payment:failed`.
	 */
	toItself?: boolean;
}

/** A channel open refused for the caller's own arguments. */
export class InvalidChannelOpenError extends InvalidRequestError {
	constructor(message: string) {
		super(message);
		this.name = 'InvalidChannelOpenError';
	}
}

/**
 * A peer dial refused for the caller's own arguments (a malformed pubkey, a
 * host without a port, a host/port pair contradicting the WebSocket url).
 * Without this the CLI's blanket wrap turns them into CONNECT_FAILED, which
 * answers 502 and tells an agent to retry a request that can never succeed.
 */
export class InvalidPeerConnectError extends InvalidRequestError {
	constructor(message: string) {
		super(message);
		this.name = 'InvalidPeerConnectError';
	}
}

/** Why a channel-funding request the node cannot currently serve was refused. */
export enum ChannelFundingUnavailableCode {
	/** No funding provider able to quote this open or splice. */
	FUNDING_PROVIDER_REQUIRED = 'FUNDING_PROVIDER_REQUIRED',
	/** Spendable balance cannot cover the funding fee. */
	INSUFFICIENT_BALANCE = 'INSUFFICIENT_BALANCE',
	/**
	 * The estimator has not delivered a sample yet; a retry succeeds. A private
	 * final opening under mainnet's rules is also refused with this when the
	 * last sample is too old or too high to go by.
	 */
	FEE_ESTIMATE_NOT_READY = 'FEE_ESTIMATE_NOT_READY',
	/** No such channel on this node. */
	CHANNEL_NOT_FOUND = 'CHANNEL_NOT_FOUND'
}

/**
 * A channel-funding request (open, max-open quote, splice quote) refused for the
 * NODE's own state or configuration rather than the caller's arguments: the
 * request is well formed, this node cannot serve it as things stand.
 * INVALID_PARAMS would be a lie for these, so each carries a code the CLI layer
 * maps to a code and status of its own (issue #471), instead of scrubbing an
 * untyped throw to a generic 500. The sibling for argument refusals is
 * InvalidChannelOpenError; node faults stay untyped and keep scrubbing.
 */
export class ChannelFundingUnavailableError extends CodedError<ChannelFundingUnavailableCode> {
	constructor(code: ChannelFundingUnavailableCode, message: string) {
		super(code, message);
		this.name = 'ChannelFundingUnavailableError';
	}
}

/**
 * A splice refused for the caller's own arguments. Same contract as
 * InvalidChannelOpenError, under its own name because a splice is not an open.
 */
export class InvalidSpliceError extends InvalidRequestError {
	constructor(message: string) {
		super(message);
		this.name = 'InvalidSpliceError';
	}
}

/**
 * Why a splice request was refused. These refusals are returned rather than
 * thrown, because a splice starts asynchronously and the request that failed
 * was well formed enough to reach the engine. Untyped, the reason survives
 * only as an English sentence, which a boundary can neither classify nor
 * answer with anything but a success (issue #618). The sibling for argument
 * refusals is InvalidSpliceError, which still throws.
 */
export enum SpliceRefusalCode {
	/** No such channel on this node. */
	CHANNEL_NOT_FOUND = 'CHANNEL_NOT_FOUND',
	/** option_splice/option_quiesce is missing on one side of the pair. */
	SPLICING_NOT_NEGOTIATED = 'SPLICING_NOT_NEGOTIATED',
	/** The amount cannot be spliced as asked (dust floors, fee above amount). */
	INVALID_PARAMS = 'INVALID_PARAMS',
	/** The channel cannot spare the amount plus the splice fee. */
	INSUFFICIENT_BALANCE = 'INSUFFICIENT_BALANCE',
	/** No funding provider able to source the splice-in's wallet inputs. */
	FUNDING_PROVIDER_REQUIRED = 'FUNDING_PROVIDER_REQUIRED',
	/**
	 * The channel would start the splice, but not yet: a previous abort is
	 * still awaiting the peer's tx_abort echo, the peer owns the current
	 * quiescence session, HTLCs are still settling, or the peer is reconnecting
	 * (issue #639). Each ends on its own, so the identical request succeeds
	 * once it does (issue #633).
	 */
	SPLICE_BUSY = 'SPLICE_BUSY',
	/** The channel exists but would not start the splice (state, peer, size). */
	SPLICE_REFUSED = 'SPLICE_REFUSED'
}

/** A refused splice: why, in one sentence and as a code. */
export interface ISpliceRefusal {
	error: string;
	code: SpliceRefusalCode;
}

/**
 * The answer from a splice request (spliceIn, spliceInWithInputs, spliceOut):
 * `ok: true` means the splice was started, not that it completed. A refusal
 * carries both the human message and the code that classifies it.
 */
export interface ISpliceRequestResult extends Partial<ISpliceRefusal> {
	ok: boolean;
}

/**
 * Startup found stored asset channels and no `auxiliaryChannels` provider to
 * run them. Thrown before any stored row is rewritten, so nothing has
 * changed: configure the provider and start again. Running such a channel
 * without its provider would sign commitments that leave out the asset.
 *
 * A final wallet is refused the same way (#2403), also for a conversion or a
 * close whose units its host has not taken, beside a provider whose
 * `dualFunding` cannot run its channels, for a channel whose records do not
 * read (`unreadable`), and while a payment is in flight beside a
 * `dualFunding` that does not declare payments (`paymentsUndeclared`).
 */
export class AuxiliaryProviderRequiredError extends CodedError<'AUXILIARY_PROVIDER_REQUIRED'> {
	/** The stored channels that carry asset state, as channel id hex. */
	readonly channelIds: readonly string[];
	/**
	 * A final wallet's channels whose records do not read, so that whether
	 * they hold an asset is not known: the reason, by channel id hex. None of
	 * them is in `channelIds`.
	 */
	readonly unreadable: ReadonlyMap<string, string>;
	/**
	 * The configured provider runs a final wallet's channels, but its
	 * `dualFunding` does not declare `assetSplicePaymentsVersion` and each of
	 * `channelIds` has a payment in flight. Declare it again to start.
	 */
	readonly paymentsUndeclared: boolean;

	constructor(
		channelIds: readonly string[],
		opts: {
			unreadable?: ReadonlyMap<string, string>;
			/** A provider is configured, and it cannot run them. */
			configured?: boolean;
			paymentsUndeclared?: boolean;
		} = {}
	) {
		const unreadable = new Map(opts.unreadable ?? []);
		const found: string[] = [];
		if (opts.paymentsUndeclared)
			found.push(
				`Storage holds ${channelIds.length} asset channel(s) with a payment ` +
					`in flight (${channelIds.join(', ')}) and the configured ` +
					'auxiliaryChannels provider does not declare ' +
					'assetSplicePaymentsVersion, so nothing would bring such a ' +
					'payment to its end; refusing to start until the provider ' +
					'declares it again'
			);
		else if (channelIds.length > 0 || unreadable.size === 0)
			found.push(
				`Storage holds ${channelIds.length} asset channel(s) ` +
					`(${channelIds.join(', ')}) and ` +
					(opts.configured
						? 'the configured auxiliaryChannels provider cannot run them; ' +
						  'refusing to start without one that can'
						: 'no auxiliaryChannels provider is configured; refusing to ' +
						  'start without it')
			);
		if (unreadable.size > 0)
			found.push(
				`Storage holds ${unreadable.size} channel(s) whose records do not ` +
					'read, so whether they hold an asset is not known: ' +
					[...unreadable]
						.map(([id, why]): string => `${id} (${why})`)
						.join(', ') +
					'; refusing to start without an auxiliaryChannels provider' +
					(opts.configured ? ' that can run them' : '')
			);
		super('AUXILIARY_PROVIDER_REQUIRED', found.join('. '));
		this.name = 'AuxiliaryProviderRequiredError';
		this.channelIds = [...channelIds];
		this.unreadable = unreadable;
		this.paymentsUndeclared = !!opts.paymentsUndeclared;
	}
}

/**
 * Startup found a stored asset channel that cannot be run although a
 * provider is configured: its row could not be read, or it carries an asset
 * channel type or funding root without the asset state that goes with them.
 * Thrown before any stored row is rewritten, so nothing has changed. The
 * node does not start without the channel, because a channel it does not
 * load is a channel it does not watch.
 */
export class AuxiliaryChannelRowError extends CodedError<'AUXILIARY_CHANNEL_ROW_INVALID'> {
	/** The stored channels that cannot be run, as channel id hex. */
	readonly channelIds: readonly string[];
	/** Why each one cannot be run, by channel id hex. */
	readonly reasons: ReadonlyMap<string, string>;

	constructor(rows: ReadonlyArray<{ channelId: string; reason: string }>) {
		super(
			'AUXILIARY_CHANNEL_ROW_INVALID',
			`Storage holds ${rows.length} asset channel(s) that cannot be run: ` +
				rows.map((row) => `${row.channelId} (${row.reason})`).join(', ') +
				'; refusing to start without them'
		);
		this.name = 'AuxiliaryChannelRowError';
		this.channelIds = rows.map((row) => row.channelId);
		this.reasons = new Map(rows.map((row) => [row.channelId, row.reason]));
	}
}

/**
 * An open or splice that did not FINISH within the wait's timeout. Distinct
 * from every other funding failure because it says nothing about the
 * operation: the wait only stopped listening, and the funding it started is
 * still live. A caller that retries on this runs a second funding beside the
 * first (issue #594).
 */
export class FundingWaitTimeoutError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'FundingWaitTimeoutError';
	}
}

// ─── Channel Health ───

export interface IChannelHealth {
	channelId: string;
	state: string;
	localBalancePct: number;
	remoteBalancePct: number;
	htlcCount: number;
	maxHtlcs: number;
	capacitySats: number;
	warnings: string[];
}

// ─── Structured Logging ───

export interface IStructuredLog {
	category:
		| 'payment'
		| 'channel'
		| 'htlc'
		| 'fee'
		| 'peer'
		| 'chain'
		| 'watchtower'
		// Splice conflict recovery (issue #760).
		| 'splice'
		// Node-level errors (ILightningError). The action is the error code, e.g.
		// CHANNEL_ERROR or AUTO_FUNDING_FAILED.
		| 'error';
	action: string;
	timestamp: number;
	data: Record<string, unknown>;
}

/**
 * How the stored network map came back (LightningNode.getGraphRestoreStats).
 * Counts are rows read from storage and what the graph held afterwards; times
 * are milliseconds. Inline, the restore runs inside the constructor; with
 * cooperativeGraphRestore it runs in slices after it.
 */
export interface IGraphRestoreStats {
	/** Whether the map came back in slices after the constructor. */
	cooperative: boolean;
	/**
	 * The network map's part, from its start to its end: reads, restores,
	 * deletes, prune, reannounce, and in slices the turns of the event loop
	 * between them.
	 */
	graphMs: number;
	/** Of graphMs, the time spent restoring: all of it inline. */
	busyMs: number;
	/** How many slices it took: 1 inline. */
	slices: number;
	/**
	 * The restore from storage inside the constructor, which includes the
	 * network map only when that is restored inline.
	 */
	restoreMs: number;
	channelRows: number;
	/**
	 * Channel rows past the freshness cutoff: not restored, and deleted when
	 * the storage can delete gossip rows.
	 */
	staleChannels: number;
	nodeRows: number;
	/**
	 * Node rows with no channel row behind them on disk: not restored, and
	 * deleted when the storage can delete gossip rows.
	 */
	orphanNodes: number;
	/** The graph once the restore and its prune are done. */
	graphChannels: number;
	graphNodes: number;
	/** Reading the channel rows and parsing them. */
	loadChannelsMs: number;
	restoreChannelsMs: number;
	/** Reading the node rows and parsing them. */
	loadNodesMs: number;
	restoreNodesMs: number;
	deleteMs: number;
	pruneMs: number;
	reannounceMs: number;
	/**
	 * Building the LightningNode, the restore included. Only BeignetNode,
	 * which builds it, can time that.
	 */
	constructMs?: number;
}

// ─── Payment Proof ───

export interface IPaymentProof {
	paymentHash: Buffer;
	preimage: Buffer;
	amountMsat: bigint;
	completedAt: number;
	invoice?: string;
	route?: IRoute;
}

// ─── Payment Intelligence ───

export interface IPaymentEstimate {
	successProbabilityPct: number;
	estimatedTimeMs: number;
	routeQuality: 'HIGH' | 'MEDIUM' | 'LOW';
	warning?: string;
	alternativeAvailable: boolean;
	/** Route fee rounded UP to whole sats, so it is safe to pass as maxFeeSats. */
	estimatedFeeSats: number;
	/** The exact route fee. */
	estimatedFeeMsat: bigint;
	hopCount: number;
}

/** Whether a node advertises asset channels, and why not when it does not. */
export type IAuxiliaryAdvertisement =
	| { advertised: true }
	| { advertised: false; reason: string };
