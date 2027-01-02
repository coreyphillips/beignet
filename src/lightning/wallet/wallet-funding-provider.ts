import { EAddressType } from '../../types';
import {
	finalFundingInputs,
	type FinalFundingWitnessSigner
} from '../storage/final-opening-funding';
import {
	finalOpeningWalletOutpoints,
	validateFinalOpening,
	type IFinalOpeningCandidate
} from '../storage/final-opening-candidate';
import type { IFinalOpeningTerms } from '../channel/final-opening-commitment';
import {
	MIN_DUST_LIMIT_SATOSHIS,
	MAX_DUST_LIMIT_SATOSHIS
} from '../channel/types';
import { DUST_LIMIT_SATS } from '../interactive-tx/validation';
import { FixedOutputFeePool } from './fixed-output-fees';
import type {
	FixedOutputFeeError,
	IFixedOutputFeeBudget,
	IFixedOutputFeePolicy,
	IFixedOutputFeePreparation,
	IFixedOutputFeePreparationRequest,
	IFixedOutputFeeResolution,
	IFixedOutputFeeStatus
} from './fixed-output-fees';
/**
 * Wallet funding provider adapter.
 *
 * Wraps the beignet Wallet class to implement IFundingProvider,
 * enabling LightningNode to auto-fund channels from the on-chain wallet.
 */

import * as bitcoin from 'bitcoinjs-lib';
import { ecc } from '../../utils/ecc';
import { getECPair } from '../../utils/ecc-apis';
import type {
	IFundingProvider,
	IUtxoSelectionOpts,
	IFeeBumpSelectionOpts,
	ISponsorCoinRule
} from '../node/types';
import type { ISpliceWalletInput } from '../channel/channel';
import { unansweredRead } from '../chain/unanswered-read';
import {
	estimateSpliceTxWeight,
	spliceFeeSats,
	dualFundingContributionWeight,
	dualFundingTopUpWeight,
	outputWeight,
	P2WPKH_INPUT_WEIGHT,
	P2WPKH_DUST_LIMIT
} from '../channel/splice-weight';

bitcoin.initEccLib(ecc);

/**
 * #2187 Step 6c1 (section 5, T1): an open, splice or funding the coins kept
 * for the private splice profile's chain spends would have covered.
 */
const SPONSOR_COINS_RESERVED = 'SPONSOR_COINS_RESERVED: the wallet keeps ';

/** Classify a scriptPubKey as one of the spendable kinds, or null. */
export function scriptKind(script: Buffer): 'p2wpkh' | 'p2tr' | null {
	if (script.length === 22 && script[0] === 0x00 && script[1] === 0x14) {
		return 'p2wpkh';
	}
	if (script.length === 34 && script[0] === 0x51 && script[1] === 0x20) {
		return 'p2tr';
	}
	return null;
}

/**
 * BIP 86/341 key-path tweak: negate the private key when its point has an
 * odd Y, then add taggedHash("TapTweak", xonly(P)).
 */
export function taprootTweakPrivateKey(
	privKey: Buffer,
	pubkey: Buffer
): Buffer {
	const xOnly = pubkey.length === 33 ? pubkey.subarray(1, 33) : pubkey;
	let priv: Uint8Array = privKey;
	if (pubkey.length === 33 && pubkey[0] === 0x03) {
		const negated = ecc.privateNegate(priv);
		if (!negated) throw new Error('taproot tweak: privateNegate failed');
		priv = negated;
	}
	const tweak = bitcoin.crypto.taggedHash('TapTweak', Buffer.from(xOnly));
	const tweaked = ecc.privateAdd(priv, tweak);
	if (!tweaked) throw new Error('taproot tweak: privateAdd failed');
	return Buffer.from(tweaked);
}

/**
 * Minimal Result-like interface matching beignet's Result<T> union type.
 * Both Ok and Err satisfy this via structural typing.
 */
interface IResult {
	isErr(): boolean;
	isOk(): boolean;
}

interface IResultOk<T> extends IResult {
	value: T;
}

interface IResultErr extends IResult {
	error: { message: string };
}

/** A wallet UTXO, shaped like beignet's IUtxo (only the fields we need). */
export interface ISpliceUtxo {
	address: string;
	path: string;
	/** Txid in big-endian (display/electrum) hex. */
	tx_hash: string;
	tx_pos: number;
	/** Value in satoshis. */
	value: number;
	/** Confirmation height; 0 = unconfirmed. */
	height: number;
	publicKey: string;
}

/**
 * Minimal wallet interface — only the methods we need.
 * Structurally compatible with beignet's Wallet class without
 * requiring an import dependency on it.
 *
 * The splice-in members (listUtxos, getPrivateKey, getChangeAddress,
 * electrum.getTransactions) are optional: channel auto-funding works without
 * them, and selectSpliceInputs throws a descriptive error if they are missing.
 */
export interface IWalletLike {
	id?: string;
	signPsbtWithOurKey?(psbt: string): IResult;
	importSignedPsbt?(signed: string, unsigned?: string): IResult;
	/** Run an explicit preparation without racing ordinary wallet sends. */
	withSendLock?<T>(fn: () => Promise<T>): Promise<T>;
	send(params: {
		address: string;
		amount: number;
		satsPerByte?: number;
		broadcast?: boolean;
		shuffleOutputs?: boolean;
	}): Promise<IResult>;
	/**
	 * Sweep the whole spendable balance to `address` (no change output). Used to
	 * fund a "max" channel: the funding output then equals inputs minus fee, which
	 * is exactly the amount the sweep quote computed, so it matches the committed
	 * funding_satoshis. Optional so minimal/legacy wallets can omit it; a max
	 * funding request against a wallet without it is rejected rather than guessed.
	 */
	sendMax?(params: {
		address: string;
		satsPerByte?: number;
		broadcast?: boolean;
	}): Promise<IResult>;
	electrum: {
		broadcastTransaction(params: {
			rawTx: string;
			subscribeToOutputAddress?: boolean;
		}): Promise<IResult>;
		getTransactions?(params: {
			txHashes: Array<{ tx_hash: string }>;
		}): Promise<IResult>;
		/**
		 * The outputs the server lists unspent now for each script hash
		 * (blockchain.scripthash.listunspent), Ok with { utxos: Array<{
		 * tx_hash, tx_pos }> }. With it a splice-in asks the chain whether the
		 * coins it took from the cached list are still unspent (issue #2246).
		 * Under rejectFailedEntries, a script whose read fails must make the
		 * whole answer an Err, never an empty or missing entry: a script
		 * left out reads as holding no coin, so its coins as spent.
		 */
		listUnspentAddressScriptHashes?(params: {
			addresses: Record<
				string,
				{
					index: number;
					path: string;
					address: string;
					scriptHash: string;
					publicKey: string;
				}
			>;
			rejectFailedEntries?: boolean;
		}): Promise<IResult>;
	};
	listUtxos?(): ISpliceUtxo[];
	/** Refresh Bitcoin change after another fee transaction consumes the available coin. */
	refreshWallet?(options: Record<string, never>): Promise<IResult>;
	/** Returns the WIF-encoded private key for a derivation path. */
	getPrivateKey?(path: string): string;
	/** Public derivation metadata survives spent-UTXO removal and wallet restart. */
	getAddressFromScriptHash?(
		hash: string
	): { address: string; path: string; publicKey: string } | undefined;
	/** Returns Result<{ address: string }>. */
	getChangeAddress?(addressType?: EAddressType): Promise<IResult>;
	/** A beignet `Network` value: 'bitcoin' | 'testnet' | 'regtest' | 'signet'. */
	network?: string;
	/** UTXO freeze API, used to pledge inputs to in-flight fundings so two
	 *  concurrent fundings can never select (and double-spend) the same coin. */
	isUtxoFrozen?(txid: string, index: number): boolean;
	freezeUtxo?(params: {
		txid: string;
		index: number;
		tag?: string;
	}): Promise<IResult>;
	/**
	 * freezeUtxo whose Ok value is { created: boolean }: whether this call
	 * added the entry, decided under the wallet's own write lock. Pledges use
	 * it to know which freezes are theirs to lift.
	 */
	freezeUtxoIfUnfrozen?(params: {
		txid: string;
		index: number;
		tag?: string;
	}): Promise<IResult>;
	unfreezeUtxo?(params: { txid: string; index: number }): Promise<IResult>;
	/**
	 * unfreezeUtxo that leaves the coin frozen (Ok, { unfrozen: false }) once
	 * an entry without tag stands on it, decided under the wallet's own write
	 * lock. A coin with nothing frozen answers Ok too, so an Err always means
	 * the tagged entry is still there.
	 */
	unfreezeUtxoIfTagged?(params: {
		txid: string;
		index: number;
		tag: string;
	}): Promise<IResult>;
	listFrozenUtxos?(): Array<{
		tx_hash: string;
		tx_pos: number;
		freezeTag?: string;
		frozenAt?: number;
	}>;
}

/**
 * Adapts a beignet Wallet into an IFundingProvider for LightningNode.
 *
 * Usage:
 *   const wallet = (await Wallet.create({ mnemonic, electrumOptions })).value;
 *   const fundingProvider = new WalletFundingProvider(wallet);
 *   const node = LightningNode.fromMnemonic(mnemonic, { fundingProvider });
 *   node.openChannel(peerPubkey, 100_000n); // fully automatic
 */
export class WalletFundingProvider implements IFundingProvider {
	private wallet: IWalletLike;
	private readonly finalOpeningCandidates?: () => IFinalOpeningCandidate[];
	private readonly finalSpliceOutpoints?: (options?: {
		tolerant?: boolean;
	}) => ReadonlySet<string>;
	private fixedOutputFeePool?: FixedOutputFeePool;
	/** Why there is no pool although a fee policy was supplied. */
	private fixedOutputFeeRefusal?: FixedOutputFeeError;

	/**
	 * Outpoints pledged to an in-flight funding, keyed txid:vout with the
	 * pledge time. A pledged coin is frozen in the wallet until either the
	 * funding tx spends it or PLEDGE_TTL_MS passes (the funding session was
	 * abandoned before broadcast). Pledge freezes persist in the wallet with
	 * PLEDGE_TAG; on restart, tagged entries this instance does not know are
	 * adopted with their original timestamp so they age out through the same
	 * TTL and spent pruning instead of locking coins forever after a crash.
	 */
	private pledged = new Map<string, number>();
	/**
	 * Pledges last renewed by pledgeTransactionInputs, i.e. held for a
	 * transaction the node is still obligated to broadcast rather than for a
	 * funding session that may simply have been abandoned.
	 */
	private renewedPledges = new Set<string>();
	/**
	 * The coins that a hold of the node's transactions on the chain has let go in
	 * this run, each with the time at which a talk has chosen it since, or 0. The
	 * same hold can come back and end again, and then that choice still stands.
	 */
	private readonly letGo = new Map<string, number>();
	/**
	 * Pledged outpoints whose wallet freeze this provider placed. A pledge can
	 * also stand on a freeze someone else holds (the user froze the coin first,
	 * or froze it while a renewal the wallet refused held only the record), and
	 * unfreezeUtxo lifts every freeze on an outpoint, so releasing that pledge
	 * must leave the wallet alone. Kept here rather than read back from the
	 * freeze tag, which a wallet need not persist.
	 */
	private ownedFreezes = new Set<string>();
	private adoptedStale = false;
	/** #2187 Step 6c1 (3.1): the node's sponsor rule, read at every prune. */
	private sponsorRule?: () => ISponsorCoinRule | undefined;
	/** The rule's last answer, which a read that throws counts as (v1.1 MUST-6). */
	private sponsorLast?: ISponsorCoinRule;
	/** The last answered coin size, for T1. */
	private sponsorCoin = 0n;
	/** The outpoints the rule held at its last read, kept from every release (3.3). */
	private sponsorHeld = new Set<string>();
	/** The coins kept for the rule, frozen from every selection but a fee bump's (3.4). */
	private sponsorKept = new Set<string>();
	/**
	 * Pledges adopted from an earlier run that nothing in this one pledged
	 * since: an earlier provider's kept coins come back as these, so the
	 * rule may keep them again at once instead of after their expiry.
	 */
	private adoptedOnly = new Set<string>();
	/**
	 * Whether an adopted pledge may be kept yet: from the first block
	 * renewal on, as the node queues every owed transaction's renewal right
	 * behind it, so a selection queued before it (the start's restored
	 * watches) never takes a coin a signed transaction still owes.
	 */
	private adoptedKeepable = false;
	private static readonly PLEDGE_TTL_MS = 10 * 60_000;
	/**
	 * Expiry for a renewed pledge. Renewals arrive once per block, and a block
	 * interval exceeds ten minutes better than a third of the time, so reusing
	 * PLEDGE_TTL_MS would leave the coin unfrozen for most of a long gap: the
	 * very window the renewal exists to close. Six intervals of slack keeps the
	 * pledge alive between blocks while still releasing the coin, on its own,
	 * for an obligation that stopped renewing.
	 */
	private static readonly RENEWED_PLEDGE_TTL_MS = 60 * 60_000;
	private static readonly PLEDGE_TAG = 'funding-pledge';

	/**
	 * Serializes every selection-then-pledge sequence. Selection excludes
	 * frozen coins, but the freeze lands only after async work (wallet.send's
	 * internal selection, the electrum prev-tx fetch), so two interleaved
	 * fundings could both select a coin before either froze it. The exact
	 * scenario pledging exists for (two fundings triggered by concurrent
	 * network events) is also the one that interleaves, so the whole
	 * select-and-pledge critical section runs under one lock.
	 */
	private selectionLock: Promise<unknown> = Promise.resolve();
	/**
	 * With fixed-output fees configured, a fee coin is prepared, reserved and
	 * spent across several wallet calls, and a second provider over the same
	 * wallet (a rebuilt node in the same process) must not select a coin in
	 * between. Those providers share one lock per wallet identity. A provider
	 * without the option never touches this map.
	 */
	private static readonly walletLocks = new Map<
		string | IWalletLike,
		Promise<unknown>
	>();
	/** Which of those locks this provider takes, settled when it is built. */
	private walletLockKey?: string | IWalletLike;

	constructor(
		wallet: IWalletLike,
		options: {
			fixedOutputFees?: IFixedOutputFeePolicy;
			finalOpeningCandidates?: () => IFinalOpeningCandidate[];
			/**
			 * The outpoints final splices and conversions hold. A fee bump or
			 * claim sweep asks with `tolerant` (#2151 Step 4c1, section 6.3): a
			 * store whose conversion records cannot be read leaves only their
			 * reservations out and reports it, so a CPFP still finds a coin,
			 * while every other selection fails closed on the strict read.
			 */
			finalSpliceOutpoints?: (options?: {
				tolerant?: boolean;
			}) => ReadonlySet<string>;
			/**
			 * A fee policy was supplied and refused. The provider is an ordinary
			 * one that says so: it reports its pool unavailable, and a selection
			 * with fixed outputs throws this. Ignored beside fixedOutputFees.
			 */
			fixedOutputFeeRefusal?: FixedOutputFeeError;
		} = {}
	) {
		this.wallet = wallet;
		this.finalOpeningCandidates = options.finalOpeningCandidates;
		this.finalSpliceOutpoints = options.finalSpliceOutpoints;
		if (!options.fixedOutputFees)
			this.fixedOutputFeeRefusal = options.fixedOutputFeeRefusal;
		if (options.fixedOutputFees)
			this.walletLockKey = wallet.id
				? `${wallet.network ?? 'bitcoin'}:${wallet.id}`
				: wallet;
		if (options.fixedOutputFees)
			this.fixedOutputFeePool = new FixedOutputFeePool(
				wallet,
				options.fixedOutputFees,
				{
					previousTransactions: (ids): Promise<Map<string, string>> =>
						this.previousTransactions(ids),
					knownTransactions: (ids): Promise<Map<string, boolean>> =>
						this.knownTransactions(ids),
					input: (coin, raw): ISpliceWalletInput =>
						this.walletInput(coin, raw, 'fixed-output fee'),
					pledge: async (txid, index, tag): Promise<void> => {
						this.adoptStalePledges();
						const existing = this.wallet
							.listFrozenUtxos?.()
							.find((coin) => coin.tx_hash === txid && coin.tx_pos === index);
						if (existing && existing.freezeTag !== tag)
							throw new Error(
								'Fixed-output fee coin is reserved by another owner'
							);
						const refusal = await this.renewRetainedPledge(txid, index);
						if (refusal || !this.ownedFreezes.has(`${txid}:${index}`))
							throw new Error(
								'Fixed-output fee pledge was refused or belongs to another owner'
							);
					},
					release: async (txid, index, tag): Promise<void> => {
						const result = await this.wallet.unfreezeUtxoIfTagged!({
							txid,
							index,
							tag
						});
						if (result.isErr())
							throw new Error(
								'Fixed-output retired reservation release failed'
							);
						if ((result as IResultOk<{ unfrozen: boolean }>).value.unfrozen) {
							const key = `${txid}:${index}`;
							this.ownedFreezes.delete(key);
							this.pledged.delete(key);
							this.renewedPledges.delete(key);
						}
					}
				}
			);
		// A freeze under the pool's tags that its journal does not own, as a
		// restore that did not carry the journal leaves behind, is released
		// now and not at the first fee selection, which may never come.
		if (this.fixedOutputFeePool)
			void this.runSelection(() =>
				this.fixedOutputFeePool!.releaseOrphanFreezes()
			).catch(() => undefined);
	}
	supportsFixedOutputFees(): boolean {
		return this.fixedOutputFeePool !== undefined;
	}

	/**
	 * What the lifetime budget for fixed-output fees stands at: its total,
	 * what is reserved, what was spent and what a new action may still take.
	 * A host reads it to warn before new fee actions are refused. Undefined
	 * without a fee policy.
	 */
	getFixedOutputFeeBudget(): IFixedOutputFeeBudget | undefined {
		return this.fixedOutputFeePool?.budget();
	}

	/**
	 * What the fee coin pool holds and can do: its budget, the fee coins
	 * ready, the open actions, the splits on their way, whether a split for
	 * a fee coin of `forFeeSatoshis` (the policy's maxFeeSatoshis when left
	 * out) could be made now, and the last refusal a selection ended with.
	 * It reads the journal and the wallet's listing and changes nothing.
	 * Undefined without a fee policy. With a policy the wallet refused, the
	 * answer is that the pool is unavailable, and the refusal.
	 */
	getFixedOutputFeeStatus(
		forFeeSatoshis?: bigint
	): IFixedOutputFeeStatus | undefined {
		if (this.fixedOutputFeePool)
			return this.fixedOutputFeePool.status(forFeeSatoshis);
		return this.fixedOutputFeeRefusal
			? { available: false, error: this.fixedOutputFeeRefusal }
			: undefined;
	}

	/**
	 * Retire a fee action after the host establishes irrevocable resolution.
	 * Name the transaction that settled it and the action is charged only the
	 * coins of its own that the transaction spent, the others going back to
	 * the pool. Without one it is charged its whole cap.
	 */
	retireFixedOutputFeeAction(
		feeActionId: string,
		resolution?: IFixedOutputFeeResolution
	): Promise<void> {
		return this.runSelection(async () => {
			await this.fixedOutputFeePool?.retire(feeActionId, resolution);
		});
	}

	/** Retained native HTLC actions for one exact channel, excluding fully retired entries. */
	getFixedOutputFeeActionIds(channelId: Buffer): readonly string[] {
		return this.fixedOutputFeePool?.actionIds(channelId) ?? [];
	}

	/**
	 * Hand the free fee coins of the pool back to the wallet, for a host
	 * that has established that no asset channel can need them. The pool
	 * keeps them while any fee action is open, or any split is unsigned or
	 * on its way. A split replacement it recorded is settled first, and not
	 * sent again. A later selection makes a split of its own. Answers whether anything was handed back; false
	 * without a fee policy.
	 */
	releaseFixedOutputFeeCoins(): Promise<boolean> {
		if (!this.fixedOutputFeePool) return Promise.resolve(false);
		return this.runSelection(() => this.fixedOutputFeePool!.releaseFreeCoins());
	}

	/**
	 * Prepare fee coins ahead of any claim, under the lock every selection of
	 * this wallet takes: up to `request.coins` free fee coins of at least
	 * `request.coinSatoshis` each (FixedOutputFeePool.prepare). Answers what
	 * it did, or why it made no split. Undefined without a fee policy.
	 */
	prepareFixedOutputFees(
		request: IFixedOutputFeePreparationRequest
	): Promise<IFixedOutputFeePreparation | undefined> {
		if (!this.fixedOutputFeePool) return Promise.resolve(undefined);
		return this.runSelection(() => this.fixedOutputFeePool!.prepare(request));
	}

	/** Run fn after every previously queued selection has finished. */
	private runSelection<T>(fn: () => Promise<T>): Promise<T> {
		if (!this.fixedOutputFeePool) {
			const run = this.selectionLock.then(fn, fn);
			this.selectionLock = run.catch(() => undefined);
			return run;
		}
		const key = this.walletLockKey!;
		const prior =
			WalletFundingProvider.walletLocks.get(key) ?? Promise.resolve();
		const run = prior.then(fn, fn);
		const settled = run.then(
			() => undefined,
			() => undefined
		);
		WalletFundingProvider.walletLocks.set(key, settled);
		void settled.then(() => {
			if (WalletFundingProvider.walletLocks.get(key) === settled)
				WalletFundingProvider.walletLocks.delete(key);
		});
		return run;
	}

	/**
	 * Freeze the outpoint and remember when we pledged it. Returns the wallet's
	 * refusal, or null once the coin is held.
	 *
	 * A refused freeze is recorded only for a renewal. A fresh selection can
	 * still abort, and recording the pledge would leave this instance believing
	 * a coin is held that the next coin selection, in this process or the next
	 * one, is free to spend. A renewal has nothing left to abort: the
	 * transaction exists and is still owed, so keeping the record is what lets
	 * this provider's own selections stay off the coin and lets the release and
	 * expiry bookkeeping still reach it.
	 */
	private async pledge(
		txid: string,
		vout: number,
		renewed = false
	): Promise<string | null> {
		const key = `${txid}:${vout}`;
		this.adoptedOnly.delete(key);
		const params = {
			txid,
			index: vout,
			tag:
				this.fixedOutputFeePool?.reservationTag(txid, vout) ??
				WalletFundingProvider.PLEDGE_TAG
		};
		let res: IResult | undefined;
		let owned: boolean;
		if (this.wallet.freezeUtxoIfUnfrozen) {
			const frozenBefore = this.wallet.isUtxoFrozen?.(txid, vout) === true;
			// A freeze queued ahead of ours in the wallet lands between any read
			// taken from here and our own write, so only the wallet can say
			// whether this call added the entry. An entry that was already there
			// leaves ownership as it stood.
			//
			// A refusal settles nothing about the entry on the coin: the read
			// above and the one below can each catch an unfreeze, queued on
			// either side of ours, whose storage write then rolls it back. Where
			// release checks the tag under the wallet's lock, ownership of a
			// freeze that is really gone lifts nothing, so a refusal leaves it as
			// it stood. A plain unfreeze would lift whatever froze the coin
			// since, so there only a coin frozen before the call stays owned.
			res = await this.wallet.freezeUtxoIfUnfrozen(params);
			owned = res.isErr()
				? this.ownedFreezes.has(key) &&
				  (frozenBefore || this.wallet.unfreezeUtxoIfTagged !== undefined)
				: (res as IResultOk<{ created: boolean }>).value.created === true ||
				  this.ownedFreezes.has(key);
		} else {
			// The wallet answers ok for a coin that is already frozen without
			// adding an entry, so the freeze is ours only when there was none
			// before it.
			const frozenBefore = this.wallet.isUtxoFrozen?.(txid, vout) === true;
			res = await this.wallet.freezeUtxo?.(params);
			// The freeze read above can be another caller's provisional entry
			// that its storage write then rolls back, letting ours land after all.
			// The wallet decides that under its own lock, and our tag on the entry
			// left standing is the only sign of it this side can read.
			owned = frozenBefore
				? this.ownedFreezes.has(key) ||
				  this.wallet
						.listFrozenUtxos?.()
						.some(
							(f) =>
								`${f.tx_hash}:${f.tx_pos}` === key && f.freezeTag === params.tag
						) === true
				: res !== undefined && !res.isErr();
		}
		const refusal = res?.isErr() ? (res as IResultErr).error.message : null;
		if (owned) this.ownedFreezes.add(key);
		// The unfrozen read can equally be an unfreeze that then rolls back and
		// restores our entry, so a refusal only ends ownership of a coin it left
		// unfrozen.
		else if (this.wallet.isUtxoFrozen?.(txid, vout) === false) {
			this.ownedFreezes.delete(key);
		}
		if (refusal === null || renewed) {
			this.pledged.set(key, Date.now());
			if (renewed) this.renewedPledges.add(key);
		}
		return refusal;
	}

	/**
	 * Renew a pledge on a fee coin that a published replacement may already
	 * have spent. The wallet refuses to freeze a coin it no longer lists, yet
	 * the freeze this provider placed earlier is durable and must keep
	 * standing across that spend and a possible reorg. So when the wallet no
	 * longer lists the coin and the standing freeze carries this provider's
	 * own tag, the renewal is recorded without asking the wallet to freeze
	 * again. Every other case is an ordinary renewal, refusals included.
	 */
	private async renewRetainedPledge(
		txid: string,
		vout: number
	): Promise<string | null> {
		const key = `${txid}:${vout}`;
		const listed =
			this.wallet
				.listUtxos?.()
				.some((u) => u.tx_hash === txid && u.tx_pos === vout) === true;
		if (
			!listed &&
			this.ownedFreezes.has(key) &&
			this.wallet.isUtxoFrozen?.(txid, vout) === true
		) {
			const tag =
				this.fixedOutputFeePool?.reservationTag(txid, vout) ??
				WalletFundingProvider.PLEDGE_TAG;
			const standing = this.wallet
				.listFrozenUtxos?.()
				.find((f) => f.tx_hash === txid && f.tx_pos === vout);
			if (standing && standing.freezeTag === tag) {
				this.pledged.set(key, Date.now());
				this.renewedPledges.add(key);
				return null;
			}
		}
		return this.pledge(txid, vout, true);
	}

	/**
	 * pledge() for a fresh selection, which must abort on a refusal. A `talk`
	 * goes on without a record of its coins; what a fee bump takes has one.
	 */
	private async pledgeOrThrow(
		txid: string,
		vout: number,
		talk = true
	): Promise<void> {
		const refusal = await this.pledge(txid, vout);
		if (refusal !== null) {
			throw new Error(
				`Failed to reserve funding input ${txid}:${vout}: ${refusal}`
			);
		}
		const key = `${txid}:${vout}`;
		if (talk && this.letGo.has(key)) this.letGo.set(key, Date.now());
	}

	/**
	 * Lift the freeze behind a pledge. Returns whether the coin ended up
	 * released, so a caller only forgets the pledge once it no longer holds
	 * anything: a wallet that refused the write still has the coin frozen, and
	 * dropping the record would leave nothing able to try again. A pledge
	 * standing on a freeze this provider did not place has nothing to lift.
	 *
	 * A user freeze on a coin we froze clears our tag or replaces our entry
	 * without telling us. Where the wallet offers it, the unfreeze checks the
	 * tag under the wallet's lock. A read from here could see a takeover whose
	 * write is still in flight and may yet roll back, or a queued user
	 * unfreeze whose failed write then restores our entry. So that wallet's
	 * refusal always keeps the pledge: it answers a coin with nothing frozen
	 * with Ok.
	 *
	 * A plain unfreezeUtxo calls a double release "not frozen", and reading
	 * the coin back is the only way to tell that from a failed write.
	 */
	private async releasePledge(txid: string, vout: number): Promise<boolean> {
		const key = `${txid}:${vout}`;
		if (!this.ownedFreezes.has(key)) return true;
		let released: boolean;
		if (this.wallet.unfreezeUtxoIfTagged) {
			const res = await this.wallet.unfreezeUtxoIfTagged({
				txid,
				index: vout,
				tag: WalletFundingProvider.PLEDGE_TAG
			});
			released = !res.isErr();
		} else {
			const res = await this.wallet.unfreezeUtxo?.({ txid, index: vout });
			released =
				!res?.isErr() || this.wallet.isUtxoFrozen?.(txid, vout) === false;
		}
		if (released) this.ownedFreezes.delete(key);
		return released;
	}

	/**
	 * Re-pledge the inputs of a transaction whose broadcast obligation is still
	 * open (IFundingProvider.pledgeTransactionInputs).
	 *
	 * Runs under the selection lock, so it can never interleave with the prune
	 * a selection performs, and only touches coins the wallet still lists as
	 * unspent: the inputs this transaction already spent need no reservation.
	 * An input the transaction spent and a later eviction gave back IS listed
	 * again, and that is precisely the coin this has to re-freeze.
	 *
	 * Every input is attempted before a refusal is reported: one coin the
	 * wallet will not freeze (it dropped out of the UTXO set mid-loop, or the
	 * blacklist write failed) says nothing about the rest, and stopping there
	 * would skip renewals the transaction needs just as much. The caller logs
	 * the refusal and the next block renews again.
	 */
	async pledgeTransactionInputs(txHex: string): Promise<void> {
		let tx: bitcoin.Transaction;
		try {
			tx = bitcoin.Transaction.fromHex(txHex);
		} catch {
			// Not a transaction we can read inputs from; nothing to reserve.
			return;
		}
		return this.runSelection(async () => {
			const utxos = this.wallet.listUtxos?.();
			// Same reading as prunePledges: no list, or an empty one, is a wallet
			// that has not loaded rather than a wallet whose coins are gone. Neither
			// expires a pledge, so neither needs a renewal.
			if (!utxos || utxos.length === 0) return;
			const live = new Set(utxos.map((u) => `${u.tx_hash}:${u.tx_pos}`));
			const refused: string[] = [];
			for (const input of tx.ins) {
				// Transaction inputs hold the txid in internal byte order.
				const txid = Buffer.from(input.hash).reverse().toString('hex');
				if (!live.has(`${txid}:${input.index}`)) continue;
				const refusal = await this.pledge(txid, input.index, true);
				// #2187 Step 6c1 (3.4): a coin a transaction still owes is not kept.
				this.sponsorKept.delete(`${txid}:${input.index}`);
				if (refusal !== null) {
					refused.push(`${txid}:${input.index}: ${refusal}`);
				}
			}
			if (refused.length > 0) {
				throw new Error(
					`Failed to reserve retained transaction inputs (${refused.join(
						'; '
					)})`
				);
			}
		});
	}

	/**
	 * Adopt pledge-tagged freezes left over from a previous run (crash between
	 * freeze and broadcast). They enter the pledged map with their persisted
	 * timestamp; an entry with no timestamp is treated as already expired, and
	 * the regular pruning unfreezes them. User freezes (no tag) are never
	 * touched.
	 *
	 * A tagged freeze is ours even when a renewal already recorded the coin: a
	 * renewal that runs before this found it frozen and could not tell.
	 */
	private adoptStalePledges(): void {
		if (this.adoptedStale) return;
		this.adoptedStale = true;
		const frozen = this.wallet.listFrozenUtxos?.() ?? [];
		for (const f of frozen) {
			if (
				f.freezeTag !== WalletFundingProvider.PLEDGE_TAG &&
				!this.fixedOutputFeePool?.ownsFreeze(f.tx_hash, f.tx_pos, f.freezeTag)
			)
				continue;
			const key = `${f.tx_hash}:${f.tx_pos}`;
			this.ownedFreezes.add(key);
			if (this.pledged.has(key)) continue;
			this.pledged.set(key, f.frozenAt ?? 0);
			this.adoptedOnly.add(key);
		}
	}

	/**
	 * Read authenticated candidates and protect only inputs assigned to this
	 * wallet. `tolerant` is the fee bump's read of the splice and conversion
	 * reservations (#2151 Step 4c1, section 6.3).
	 */
	private finalOpeningOutpoints(tolerant = false): Set<string> {
		const reserved = finalOpeningWalletOutpoints(
			this.finalOpeningCandidates?.() ?? []
		);
		for (const input of (tolerant
			? this.finalSpliceOutpoints?.({ tolerant: true })
			: this.finalSpliceOutpoints?.()) ?? [])
			reserved.add(input);
		return reserved;
	}

	private async renewLiveFinalPledges(
		utxos?: readonly ISpliceUtxo[],
		tolerant = false
	): Promise<void> {
		if (!this.finalOpeningCandidates) return;
		const reserved = this.finalOpeningOutpoints(tolerant);
		if (reserved.size === 0) return;
		const refused: string[] = [];
		for (const coin of utxos ?? this.wallet.listUtxos?.() ?? []) {
			const outpoint = coin.tx_hash + ':' + coin.tx_pos;
			if (!reserved.has(outpoint)) continue;
			const refusal = await this.pledge(coin.tx_hash, coin.tx_pos, true);
			if (refusal !== null) refused.push(outpoint);
		}
		if (refused.length)
			throw new Error(
				'Could not reserve final opening inputs ' + refused.join(', ')
			);
	}

	renewFinalOpeningPledges(): Promise<void> {
		if (!this.finalOpeningCandidates && !this.sponsorRule)
			return Promise.resolve();
		// #2187 Step 6c1 (diff review NOTE-4): with no final opening, nothing
		// held or kept and no answer (the switch off), nothing runs, as at
		// the base.
		if (
			!this.finalOpeningCandidates &&
			!this.sponsorLast &&
			!this.sponsorHeld.size &&
			!this.sponsorKept.size
		) {
			const call = this.callSponsorRule();
			if (!call.threw && call.answer === undefined) return Promise.resolve();
		}
		return this.runSelection(async (): Promise<void> => {
			// The owed renewals queued behind this one pledge only what the
			// wallet lists, so an empty listing (not loaded yet) leaves
			// adopted pledges as they were (diff review recheck R-1).
			if (this.wallet.listUtxos?.().length) this.adoptedKeepable = true;
			// #2187 Step 6c1 (3.2 with v1.1 SHOULD-1): a rule that answers
			// runs the whole prune at every block. Read under the lock: an
			// answer from before a selection queued ahead of this one would
			// undo that selection's fresher read (diff review recheck R-2).
			const rule = this.readSponsorRule();
			if (rule) return this.prunePledges(undefined, false, rule);
			if (this.finalOpeningCandidates) await this.renewLiveFinalPledges();
		});
	}

	/**
	 * Let go of the coins that a talk about an opening or a splice had chosen
	 * when an earlier run ended in the middle of it (issue #2431): the freeze
	 * is on disk, and nothing knows the talk any more. They are the pledges of
	 * an earlier run that nothing in this one has made again and that nothing
	 * names: no stored opening or splice, not what the node's transactions on
	 * the chain hold or keep, not the fee pool, and not `owed`, the coins of
	 * what the node may still send. False where the wallet lists no coin,
	 * which is one that has not loaded, or refused: the caller asks again.
	 */
	releaseUnfinishedPledges(owed: () => ReadonlySet<string>): Promise<boolean> {
		return this.runSelection(async (): Promise<boolean> => {
			if (!this.wallet.listUtxos?.().length) return false;
			this.adoptStalePledges();
			const left = [...this.adoptedOnly].filter((key): boolean =>
				this.pledged.has(key)
			);
			if (!left.length) return true;
			const named = new Set([
				...this.finalOpeningOutpoints(),
				...(this.readSponsorRule()?.held ?? []),
				...this.sponsorHeld,
				...this.sponsorKept,
				...(this.fixedOutputFeePool?.reservedOutpoints() ?? []),
				...owed()
			]);
			let refused = false;
			for (const key of left) {
				if (named.has(key)) continue;
				const sep = key.lastIndexOf(':');
				if (
					await this.releasePledge(
						key.slice(0, sep),
						Number(key.slice(sep + 1))
					)
				)
					this.forget(key);
				else refused = true;
			}
			return !refused;
		});
	}

	/**
	 * A person lifted the freeze of this coin by hand, so no selection of this
	 * provider leaves it out any more either (issue #2431). A coin of the fee
	 * pool stays the pool's. It does not queue behind a selection, which may be
	 * waiting for the send lock that the caller has.
	 */
	forgetPledge(txid: string, vout: number): void {
		if (!this.fixedOutputFeePool?.isReserved(txid, vout))
			this.forget(`${txid}:${vout}`);
	}

	private forget(key: string): void {
		this.pledged.delete(key);
		this.renewedPledges.delete(key);
		this.ownedFreezes.delete(key);
		this.adoptedOnly.delete(key);
		this.sponsorKept.delete(key);
	}

	/**
	 * #2187 Step 6c1 (3.1): the node's rule for the coins its chain spends
	 * of the private splice profile keep, read at every prune.
	 */
	keepSponsorCoins(rule: () => ISponsorCoinRule | undefined): void {
		this.sponsorRule = rule;
	}

	/** What the node's transactions on the chain hold now (`txid:vout`). */
	heldSponsorCoins(): ReadonlySet<string> {
		return this.sponsorRule?.()?.held ?? new Set();
	}

	/**
	 * Freeze what they hold of the coins that the wallet lists now, for a
	 * caller that has the wallet's send lock and is about to pick coins. It
	 * does not queue behind a selection, which may be waiting for that lock.
	 */
	async freezeHeldSponsorCoins(): Promise<void> {
		const held = this.heldSponsorCoins();
		for (const { tx_hash, tx_pos } of this.wallet.listUtxos?.() ?? []) {
			if (!held.has(`${tx_hash}:${tx_pos}`)) continue;
			const refusal = await this.pledge(tx_hash, tx_pos, true);
			if (refusal !== null)
				throw new Error(
					`Could not set ${tx_hash}:${tx_pos} aside for a channel's close: ${refusal}`
				);
		}
	}

	/**
	 * Keep what the host names now (`claimCoins`), for a caller about to pick
	 * coins with the wallet itself. It queues behind the selections, and one of
	 * those may wait for the wallet's send lock, so the caller must not have that
	 * lock yet. Nothing runs, and no selection is waited for, where the host has
	 * no `claimCoins`.
	 */
	async renewClaimCoins(): Promise<void> {
		if (!this.sponsorRule || (this.sponsorLast && !this.sponsorLast.toCome))
			return;
		if (!this.sponsorLast) {
			const { answer, threw } = this.callSponsorRule();
			if (!threw && !(answer as ISponsorCoinRule | undefined)?.toCome) return;
		}
		await this.runSelection(async (): Promise<void> => {
			const rule = this.readSponsorRule();
			if (rule?.toCome) await this.prunePledges(undefined, false, rule);
		});
	}

	/**
	 * The coins of the wallet (`txid:vout`) that are frozen for claims on the
	 * chain, those that a claim holds among them. Empty where the host has no
	 * `claimCoins`.
	 */
	claimCoins(): ReadonlySet<string> {
		const coins = new Set<string>();
		if (!this.sponsorLast?.toCome) return coins;
		for (const { tx_hash, tx_pos } of this.wallet.listUtxos?.() ?? []) {
			const key = `${tx_hash}:${tx_pos}`;
			if (
				(this.sponsorKept.has(key) || this.sponsorHeld.has(key)) &&
				this.wallet.isUtxoFrozen?.(tx_hash, tx_pos)
			)
				coins.add(key);
		}
		return coins;
	}

	/**
	 * #2187 Step 6c1 (3.4 with v1.1 MUST-3): the coins a sponsor coin of
	 * `coinSatoshis` may be, the kept ones included. Never throws.
	 */
	sponsorCoinsReady(coinSatoshis: bigint): number {
		try {
			return this.sponsorCoins(
				coinSatoshis,
				this.sponsorHeld,
				this.finalOpeningOutpoints()
			).length;
		} catch {
			return 0;
		}
	}

	/**
	 * #2187 Step 6c1 (3.2 with v1.1 MUST-6): the rule's answer; a throw or
	 * an answer that is not an object counts as the last one. An undefined
	 * answer holds nothing.
	 */
	private readSponsorRule(
		call = this.callSponsorRule()
	): ISponsorCoinRule | undefined {
		if (!this.sponsorRule) return undefined;
		if (call.threw) return this.sponsorLast;
		const answer = call.answer;
		if (answer !== undefined && (typeof answer !== 'object' || answer === null))
			return this.sponsorLast;
		this.sponsorLast = answer as ISponsorCoinRule | undefined;
		if (this.sponsorLast) this.sponsorCoin = this.sponsorLast.coinSatoshis;
		else this.sponsorHeld = new Set();
		return this.sponsorLast;
	}

	/** One call of the rule, contained (v1.1 MUST-6). */
	private callSponsorRule(): { answer?: unknown; threw?: true } {
		try {
			return { answer: this.sponsorRule?.() };
		} catch {
			return { threw: true };
		}
	}

	/** Each frozen coin's freeze tag, keyed txid:vout. */
	private frozenTags(): Map<string, string | undefined> {
		const tags = new Map<string, string | undefined>();
		for (const f of this.wallet.listFrozenUtxos?.() ?? [])
			tags.set(f.tx_hash + ':' + f.tx_pos, f.freezeTag);
		return tags;
	}

	/**
	 * #2187 Step 6c1 (3.4 with v1.1 MUST-3): the confirmed P2WPKH coins of
	 * at least `coinSatoshis` that nothing else holds, each free or kept
	 * by this provider under its own freeze, smallest first.
	 */
	private sponsorCoins(
		coinSatoshis: bigint,
		held: ReadonlySet<string>,
		final: ReadonlySet<string>,
		utxos: readonly ISpliceUtxo[] = this.wallet.listUtxos?.() ?? []
	): ISpliceUtxo[] {
		const tags = this.frozenTags();
		const network = this.bitcoinJsNetwork();
		const key = (u: ISpliceUtxo): string => u.tx_hash + ':' + u.tx_pos;
		return utxos
			.filter((u): boolean => {
				const k = key(u);
				if (
					!(u.height > 0) ||
					BigInt(u.value) < coinSatoshis ||
					held.has(k) ||
					final.has(k) ||
					this.fixedOutputFeePool?.isReserved(u.tx_hash, u.tx_pos)
				)
					return false;
				const frozen = this.wallet.isUtxoFrozen?.(u.tx_hash, u.tx_pos) === true;
				// A kept coin whose freeze another freezer took over is theirs; an
				// earlier provider's, adopted, may be kept again.
				const kept =
					(this.sponsorKept.has(k) ||
						(this.adoptedKeepable && this.adoptedOnly.has(k))) &&
					(!frozen ||
						(this.wallet.listFrozenUtxos
							? tags.get(k) ===
							  (this.fixedOutputFeePool?.reservationTag(u.tx_hash, u.tx_pos) ??
									WalletFundingProvider.PLEDGE_TAG)
							: this.ownedFreezes.has(k)));
				if (!kept && (frozen || this.pledged.has(k))) return false;
				try {
					return (
						scriptKind(bitcoin.address.toOutputScript(u.address, network)) ===
						'p2wpkh'
					);
				} catch {
					return false;
				}
			})
			.sort(
				(a, b): number =>
					a.value - b.value || (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0)
			);
	}

	/**
	 * #2187 Step 6c1 (3.3 with v1.1 MUST-3): lift a pledge the rule no
	 * longer names, only one this provider placed that nothing else names.
	 * False when the wallet refused or a read of what is owed failed, so the
	 * next read retries it.
	 */
	private async releaseSponsorPledge(
		key: string,
		{ held, owed }: ISponsorCoinRule,
		final: ReadonlySet<string>
	): Promise<boolean> {
		const sep = key.lastIndexOf(':');
		const txid = key.slice(0, sep),
			vout = Number(key.slice(sep + 1));
		try {
			if (
				!this.pledged.has(key) ||
				!this.ownedFreezes.has(key) ||
				held.has(key) ||
				final.has(key) ||
				owed?.().has(key) ||
				this.fixedOutputFeePool?.isReserved(txid, vout)
			)
				return true;
			return await this.endHold(txid, vout);
		} catch {
			return false;
		}
	}

	/**
	 * A hold of the node's transactions on the chain is over. The coin is free,
	 * or goes back to the talk that has chosen it since an earlier end of it, for
	 * the rest of its ten minutes. False when the wallet refused.
	 */
	private async endHold(txid: string, vout: number): Promise<boolean> {
		const key = `${txid}:${vout}`;
		const chosen = this.letGo.get(key) ?? 0;
		this.letGo.set(key, chosen);
		if (Date.now() - chosen <= WalletFundingProvider.PLEDGE_TTL_MS) {
			this.pledged.set(key, chosen);
			this.renewedPledges.delete(key);
			return true;
		}
		if (!(await this.releasePledge(txid, vout))) return false;
		this.pledged.delete(key);
		this.renewedPledges.delete(key);
		return true;
	}

	/**
	 * #2187 Step 6c1 (3.3 and 3.4 with v1.1 MUST-3, MUST-6 and SHOULD-1):
	 * the held outpoints the wallet lists pledged as renewals and the ones
	 * the last read held released, then the kept coins released and
	 * chosen. Nothing here throws: a refused pledge or release is tried
	 * again at the next read.
	 */
	private async applySponsorRule(
		rule: ISponsorCoinRule,
		utxos: readonly ISpliceUtxo[]
	): Promise<void> {
		const live = new Set(utxos.map((u): string => u.tx_hash + ':' + u.tx_pos));
		const renew = async (key: string): Promise<void> => {
			const sep = key.lastIndexOf(':');
			try {
				await this.pledge(key.slice(0, sep), Number(key.slice(sep + 1)), true);
			} catch {
				// The next read renews it.
			}
		};
		for (const key of rule.held) if (live.has(key)) await renew(key);
		let final: Set<string>;
		try {
			final = this.finalOpeningOutpoints();
		} catch {
			// Unread reservations: nothing is released or newly kept.
			this.sponsorHeld = new Set([...this.sponsorHeld, ...rule.held]);
			return;
		}
		const coins = this.sponsorCoins(rule.coinSatoshis, rule.held, final, utxos);
		// Smallest first, so those for `spends` are among those to come.
		const toCome = coins
			.slice(0, rule.toCome?.count ?? 0)
			.filter((u): boolean => BigInt(u.value) <= rule.toCome!.mostSatoshis);
		const chosen = new Set(
			coins
				.slice(0, Math.max(0, rule.spends, toCome.length))
				.map((u): string => u.tx_hash + ':' + u.tx_pos)
		);
		const held = new Set(rule.held);
		for (const key of this.sponsorHeld)
			if (
				!rule.held.has(key) &&
				!chosen.has(key) &&
				!(await this.releaseSponsorPledge(key, rule, final))
			)
				held.add(key);
		this.sponsorHeld = held;
		for (const key of [...this.sponsorKept])
			if (
				!chosen.has(key) &&
				(rule.held.has(key) ||
					(await this.releaseSponsorPledge(key, rule, final)))
			)
				this.sponsorKept.delete(key);
		for (const key of chosen) {
			await renew(key);
			this.sponsorKept.add(key);
		}
	}

	/** The listed coins kept for the rule, in a selection's order. */
	private sponsorKeptCoins(): ISpliceUtxo[] {
		if (!this.sponsorKept.size) return [];
		let final: Set<string>;
		try {
			final = this.finalOpeningOutpoints(true);
		} catch {
			return [];
		}
		return this.sponsorCoins(0n, this.sponsorHeld, final)
			.filter((u): boolean => this.sponsorKept.has(u.tx_hash + ':' + u.tx_pos))
			.sort((a, b): number => b.value - a.value);
	}

	/** Each listed coin kept for the rule, value summed. */
	private sponsorKeptValue(): bigint {
		let sum = 0n;
		for (const u of this.wallet.listUtxos?.() ?? [])
			if (this.sponsorKept.has(u.tx_hash + ':' + u.tx_pos))
				sum += BigInt(u.value);
		return sum;
	}

	/** T1, naming the kept coins and what was asked of the wallet. */
	private sponsorReserved(asked: string): Error {
		return new Error(
			SPONSOR_COINS_RESERVED +
				this.sponsorKept.size +
				' confirmed coin(s) of at least ' +
				this.sponsorCoin +
				' sat for asset HTLC claims on the chain; ' +
				asked
		);
	}

	/** Unfreeze pledges whose funding tx spent them or that timed out. */
	private async prunePledges(
		protectedInputs?: ReadonlySet<string>,
		tolerant = false,
		read?: ISponsorCoinRule
	): Promise<void> {
		this.adoptStalePledges();
		// #2187 Step 6c1 (3.2 with v1.1 SHOULD-1): the rule, before any early
		// return; its held outpoints are kept from the spent and expired arms.
		const rule = read ?? this.readSponsorRule();
		protectedInputs = new Set([
			...(protectedInputs ?? []),
			...(this.fixedOutputFeePool?.reservedOutpoints() ?? []),
			...(rule?.held ?? [])
		]);
		if (
			(!this.finalOpeningCandidates && this.pledged.size === 0 && !rule) ||
			!this.wallet.listUtxos
		)
			return;
		const utxos = this.wallet.listUtxos();
		// An empty UTXO list is indistinguishable from a wallet that has not
		// loaded or refreshed yet. Treating everything as spent would mass
		// unfreeze valid pledges, and with no coins there is nothing a pledge
		// could block anyway.
		if (utxos.length === 0) return;
		if (this.finalOpeningCandidates)
			await this.renewLiveFinalPledges(utxos, tolerant);
		const live = new Set(utxos.map((u) => `${u.tx_hash}:${u.tx_pos}`));
		const now = Date.now();
		for (const key of [...this.pledged.keys()]) {
			if (protectedInputs?.has(key)) continue;
			// Read the timestamp live: a renewal can land between this snapshot
			// and the unfreeze below, and expiring it on the stale one would drop
			// the reservation the renewal just made.
			const ts = this.pledged.get(key);
			if (ts === undefined) continue;
			const ttl = this.renewedPledges.has(key)
				? WalletFundingProvider.RENEWED_PLEDGE_TTL_MS
				: WalletFundingProvider.PLEDGE_TTL_MS;
			const spent = !live.has(key);
			const expired = now - ts > ttl;
			if (spent || expired) {
				const sep = key.lastIndexOf(':');
				const released = await this.releasePledge(
					key.slice(0, sep),
					Number(key.slice(sep + 1))
				);
				// A refused unfreeze keeps the coin frozen, so keep the entry
				// that the next prune retries it from. Forgetting it here would
				// strand the coin: nothing else in this process knows the freeze
				// is ours to lift.
				if (!released) continue;
				this.pledged.delete(key);
				this.renewedPledges.delete(key);
			}
		}
		for (const key of this.sponsorKept)
			if (!this.pledged.has(key)) this.sponsorKept.delete(key);
		if (rule) await this.applySponsorRule(rule, utxos);
	}

	/**
	 * Release the pledges holding these exact outpoints
	 * (IFundingProvider.releaseInputPledges, issue #311).
	 *
	 * Runs under the selection lock so it never interleaves with a
	 * select-and-pledge or a renewal; a release racing a per-block renewal is
	 * self-healing anyway (the next pledgeTransactionInputs re-freezes).
	 * Adopting stale pledges first makes a pledge persisted by a previous run
	 * releasable too. Only outpoints in the pledged map are touched, and only
	 * the freezes this provider placed are lifted, so user freezes are safe
	 * and unknown outpoints (including a double release) are no-ops.
	 */
	async releaseInputPledges(
		outpoints: Array<{ txid: string; vout: number }>,
		lost?: true
	): Promise<void> {
		if (outpoints.length === 0) return;
		return this.runSelection(() => {
			this.adoptStalePledges();
			return this.releaseInputPledgesLocked(outpoints, lost);
		});
	}

	private async releaseInputPledgesLocked(
		outpoints: Array<{ txid: string; vout: number }>,
		lost = false
	): Promise<void> {
		const final = this.finalOpeningOutpoints();
		const owed = lost ? this.readSponsorRule()?.owed?.() : undefined;
		for (const { txid, vout } of outpoints) {
			const key = `${txid}:${vout}`;
			const chosen = this.letGo.get(key) ?? 0;
			// A talk that ends has not chosen the coin any more.
			if (lost || this.letGo.has(key)) this.letGo.set(key, lost ? chosen : 0);
			if (
				!this.pledged.has(key) ||
				final.has(key) ||
				owed?.has(key) ||
				this.sponsorHeld.has(key) ||
				this.fixedOutputFeePool?.isReserved(txid, vout)
			)
				continue;
			if (lost) {
				if (await this.endHold(txid, vout)) continue;
			} else if (await this.releasePledge(txid, vout)) {
				this.pledged.delete(key);
				this.renewedPledges.delete(key);
				continue;
			}
			// The coin is still frozen. Keep the entry, but age it out so
			// the next prune retries the unfreeze instead of holding the
			// release for a TTL nothing is waiting on any more.
			this.pledged.set(key, 0);
			this.renewedPledges.delete(key);
		}
	}

	async buildFundingTransaction(
		address: string,
		amountSats: bigint,
		satsPerByte?: number,
		max = false
	): Promise<{ txHex: string; txid: Buffer; outputIndex: number }> {
		return this.runSelection(() =>
			this.buildFundingTransactionLocked(address, amountSats, satsPerByte, max)
		);
	}

	private async buildFundingTransactionLocked(
		address: string,
		amountSats: bigint,
		satsPerByte?: number,
		max = false
	): Promise<{ txHex: string; txid: Buffer; outputIndex: number }> {
		// Refresh pledges BEFORE coin selection: expired or spent freezes must
		// be lifted and live ones enforced when the wallet picks inputs.
		await this.prunePledges();
		let result: IResult;
		if (max) {
			// A max channel sweeps the whole balance into the funding output. Funding
			// it as a fixed-amount send instead adds a change output whose fee the
			// swept balance cannot cover, so the fixed path fails at the exact max
			// ("New total amount exceeds the available balance"). Sweeping produces a
			// no-change tx whose output is inputs minus fee, i.e. the amount the
			// caller already committed as funding_satoshis.
			if (!this.wallet.sendMax) {
				throw new Error(
					'Wallet does not support max funding (sendMax unavailable)'
				);
			}
			result = await this.wallet.sendMax({
				address,
				broadcast: false,
				...(satsPerByte !== undefined ? { satsPerByte } : {})
			});
		} else {
			const sendParams: {
				address: string;
				amount: number;
				broadcast: boolean;
				shuffleOutputs: boolean;
				satsPerByte?: number;
			} = {
				address,
				amount: Number(amountSats),
				broadcast: false,
				shuffleOutputs: true
			};
			if (satsPerByte !== undefined) {
				sendParams.satsPerByte = satsPerByte;
			}
			result = await this.wallet.send(sendParams);
		}
		if (result.isErr()) {
			const failed = `Wallet send failed: ${
				(result as IResultErr).error.message
			}`;
			throw this.fundingReserved(amountSats, failed) ?? new Error(failed);
		}

		const txHex = (result as IResultOk<string>).value;
		const tx = bitcoin.Transaction.fromHex(txHex);

		// Pledge the built tx's inputs: the tx is broadcast later (after the
		// channel handshake), and until the wallet sees that spend these coins
		// must be off limits to every other funding.
		for (const input of tx.ins) {
			const txid = Buffer.from(input.hash).reverse().toString('hex');
			await this.pledgeOrThrow(txid, input.index);
		}

		// Find the output that pays to the P2WSH funding address
		const targetScript = bitcoin.address.toOutputScript(
			address,
			this.detectNetwork(address)
		);
		let outputIndex = -1;
		for (let i = 0; i < tx.outs.length; i++) {
			if (tx.outs[i].script.equals(targetScript)) {
				outputIndex = i;
				break;
			}
		}

		if (outputIndex === -1) {
			throw new Error('Funding output not found in transaction');
		}

		// The commitment is built against the committed funding_satoshis, so the
		// on-chain funding output must equal it exactly — for EVERY open, not
		// just max sweeps. A max sweep is priced from the same balance and rate
		// as the amount already committed, so a mismatch means the balance
		// drifted between quote and funding. A fixed-amount send can also come
		// back short: near the balance ceiling the wallet quietly reduces the
		// amount instead of failing when amount + fee exceeds the balance
		// (observed live: 499170 requested, 499004 funded, no change output).
		// Signing a commitment against a short output produces a channel whose
		// funding the peer's on-chain check rejects; failing here instead
		// aborts the open cleanly.
		const fundedValue = tx.outs[outputIndex].value;
		if (fundedValue !== Number(amountSats)) {
			const altered = `Funding output (${fundedValue} sats) does not match committed funding amount (${amountSats} sats); ${
				max
					? 'on-chain balance changed since the amount was quoted'
					: 'the wallet altered the send amount (likely insufficient balance for amount + fee)'
			}`;
			throw this.fundingReserved(amountSats, altered) ?? new Error(altered);
		}

		// getHash() returns txid in internal byte order (per BOLT 2)
		const txid = Buffer.from(tx.getHash());

		return { txHex, txid, outputIndex };
	}

	/**
	 * #2187 Step 6c1 (3.5 with v1.1 SHOULD-3 (c)): T1 for a funding the
	 * wallet refused or altered that the kept coins would have covered.
	 */
	private fundingReserved(
		amountSats: bigint,
		cause: string
	): Error | undefined {
		if (!this.sponsorKept.size) return undefined;
		let free = 0n;
		for (const u of this.wallet.listUtxos?.() ?? [])
			if (
				u.height > 0 &&
				this.wallet.isUtxoFrozen?.(u.tx_hash, u.tx_pos) !== true &&
				!this.pledged.has(u.tx_hash + ':' + u.tx_pos)
			)
				free += BigInt(u.value);
		return amountSats <= free + this.sponsorKeptValue()
			? this.sponsorReserved(
					// Diff review NOTE-2: the wallet's own reason follows T1.
					`funding needs ${amountSats} sat and ${free} sat are free: ${cause}`
			  )
			: undefined;
	}

	async broadcastTransaction(txHex: string): Promise<string> {
		const result = await this.wallet.electrum.broadcastTransaction({
			rawTx: txHex
		});
		if (result.isErr()) {
			throw new Error(
				`Broadcast failed: ${(result as IResultErr).error.message}`
			);
		}
		return (result as IResultOk<string>).value;
	}

	/**
	 * Source wallet inputs + a change script for a splice-in.
	 *
	 * Selects P2WPKH UTXOs (confirmed first, largest first) until they cover
	 * amount + the splice tx fee — computed with the SAME weight formula the
	 * channel uses (the channel derives change = walletTotal - amount - fee, so
	 * under-selection would produce an underfunded splice tx). Each input
	 * carries a signWitness closure so wallet keys never leave this method.
	 */
	async selectSpliceInputs(
		amountSats: bigint,
		feeratePerKw: number,
		opts?: IUtxoSelectionOpts,
		taprootSharedInput = false
	): Promise<{ inputs: ISpliceWalletInput[]; changeScript: Buffer }> {
		// Cover the splice amount plus the splice tx fee, recomputed per added
		// input using the SAME weight formula the channel uses to derive change.
		return this.gatherWalletInputs(
			'splice-in',
			(selectedCount) =>
				amountSats +
				spliceFeeSats(
					estimateSpliceTxWeight({
						taprootSharedInput,
						walletInputCount: selectedCount,
						changeScriptLen: 22
					}),
					feeratePerKw
				),
			false,
			opts
		);
	}

	/**
	 * Source wallet inputs + a change script to fund an anchor fee bump.
	 *
	 * `targetFeeSats` is the fee the bumped tx must pay excluding the wallet's own
	 * inputs/change; we add the marginal fee of those inputs (and one P2WPKH
	 * change output) plus a dust buffer so the chain layer can finalise a
	 * non-dust change. Inputs reuse the same P2WPKH signWitness recipe as
	 * splice-in (SIGHASH_ALL; keys never leave the closure).
	 */
	async selectFeeBumpInputs(
		targetFeeSats: bigint,
		feeratePerKw: number,
		opts?: IFeeBumpSelectionOpts
	): Promise<{
		inputs: ISpliceWalletInput[];
		changeScript: Buffer;
		maxFeeSatoshis?: bigint;
	}> {
		if (opts?.fixedOutputs) {
			if (!this.fixedOutputFeePool)
				throw (
					this.fixedOutputFeeRefusal ??
					new Error('Fixed-output fee preparation is not configured')
				);
			return this.runSelection(() =>
				this.fixedOutputFeePool!.select(targetFeeSats, feeratePerKw, opts)
			);
		}
		// P2WPKH only: the fee-bump attach paths (sweep.ts) sign wallet inputs
		// with (tx, index, value) and cannot supply the full prevout set a
		// P2TR input's BIP 341 sighash commits to.
		return this.gatherWalletInputs(
			'fee-bump',
			(selectedCount) =>
				targetFeeSats +
				spliceFeeSats(
					selectedCount * P2WPKH_INPUT_WEIGHT + outputWeight(22),
					feeratePerKw
				) +
				P2WPKH_DUST_LIMIT,
			true,
			undefined,
			opts
		);
	}

	/**
	 * The UTXOs a splice-in (or fee bump) may spend. P2WPKH and P2TR
	 * (key-path) coins: the two script kinds this provider knows how to
	 * sign. Weight estimation stays on the P2WPKH figure, which
	 * over-estimates a taproot input, so fees err on the safe side.
	 * Confirmed before unconfirmed, then largest first within each group.
	 *
	 * `p2wpkhOnly` restricts selection to P2WPKH for callers whose signing
	 * path cannot supply the full prevout set a BIP 341 sighash commits to
	 * (the fee-bump attach paths in sweep.ts sign with (tx, index, value)
	 * only, so a P2TR input would throw at signing time).
	 */
	private spendableP2wpkhUtxos(p2wpkhOnly = false): ISpliceUtxo[] {
		if (!this.wallet.listUtxos) return [];
		const network = this.bitcoinJsNetwork();
		// Read once for the whole selection, not once for every coin.
		const feeCoins = this.fixedOutputFeePool?.reservedOutpoints();
		const candidates = this.wallet.listUtxos().filter((u) => {
			// Frozen coins (pledged to an in-flight funding, or frozen by the
			// user) are excluded from selection; listUtxos itself does not
			// filter them. A renewal whose freeze the wallet refused is held in
			// the pledged map alone, and a coin a transaction still owes must
			// not go to a second selection just because the blacklist write
			// failed.
			if (this.wallet.isUtxoFrozen?.(u.tx_hash, u.tx_pos)) return false;
			if (this.pledged.has(`${u.tx_hash}:${u.tx_pos}`)) return false;
			if (feeCoins?.has(`${u.tx_hash.toLowerCase()}:${u.tx_pos}`)) return false;
			try {
				const kind = scriptKind(
					bitcoin.address.toOutputScript(u.address, network)
				);
				return p2wpkhOnly ? kind === 'p2wpkh' : kind !== null;
			} catch {
				return false;
			}
		});
		candidates.sort((a, b) => {
			const aConf = a.height > 0 ? 0 : 1;
			const bConf = b.height > 0 ? 0 : 1;
			if (aConf !== bConf) return aConf - bConf;
			return b.value - a.value;
		});
		return candidates;
	}

	/**
	 * Price a splice-in without performing one: what the wallet could add to a
	 * channel at this feerate. Uses the SAME UTXO filter and weight formula as
	 * selectSpliceInputs, so the quoted maximum is an amount the selection will
	 * actually fund rather than a guess reconstructed in a UI. The maximum
	 * sweeps every spendable UTXO; the change output the weight includes is
	 * dropped as dust by the channel, a slight, safe overestimate of the fee.
	 */
	quoteSpliceIn(
		feeratePerKw: number,
		taprootSharedInput = false
	): {
		spendableSats: bigint;
		feeSats: bigint;
		maxAmountSats: bigint;
		inputCount: number;
	} {
		const candidates = this.spendableP2wpkhUtxos();
		const spendableSats = candidates.reduce((s, u) => s + BigInt(u.value), 0n);
		const feeSats = spliceFeeSats(
			estimateSpliceTxWeight({
				taprootSharedInput,
				walletInputCount: Math.max(1, candidates.length),
				changeScriptLen: 22
			}),
			feeratePerKw
		);
		const maxAmountSats =
			spendableSats > feeSats ? spendableSats - feeSats : 0n;
		return {
			spendableSats,
			feeSats,
			maxAmountSats,
			inputCount: candidates.length
		};
	}

	/**
	 * Price a max (sweep-everything) dual-funded open: every spendable P2WPKH
	 * UTXO goes in, and the committed funding amount is what remains after the
	 * initiator's interactive-tx fee share. Priced with the SAME weight formula
	 * the channel's contribution computation applies, so at funding time the
	 * derived change is exactly zero and the funding tx has no change output.
	 */
	quoteDualFundingMax(feeratePerKw: number): {
		fundingSatoshis: bigint;
		spendableSats: bigint;
		feeSats: bigint;
		inputCount: number;
	} {
		const candidates = this.spendableP2wpkhUtxos();
		const spendableSats = candidates.reduce((s, u) => s + BigInt(u.value), 0n);
		const feeSats = spliceFeeSats(
			dualFundingContributionWeight(candidates.length, true),
			feeratePerKw
		);
		return {
			fundingSatoshis: spendableSats > feeSats ? spendableSats - feeSats : 0n,
			spendableSats,
			feeSats,
			inputCount: candidates.length
		};
	}

	/**
	 * Select EVERY spendable P2WPKH UTXO for a max dual-funded open, with the
	 * same signing closures as splice-in. The change script is still returned
	 * for the channel's derivation, which nets change out to zero when the
	 * balance matches the quote.
	 */
	async selectMaxDualFundingInputs(): Promise<{
		inputs: ISpliceWalletInput[];
		changeScript: Buffer;
	}> {
		// Target the full spendable balance so selection takes every UTXO.
		const total = this.spendableP2wpkhUtxos().reduce(
			(s, u) => s + BigInt(u.value),
			0n
		);
		return this.gatherWalletInputs('max-funded v2 open', () => total);
	}

	/**
	 * Source wallet inputs + a change script for a fixed-amount dual-funded
	 * (v2 open) contribution: the opener's auto-funding, a lease seller's
	 * acceptor contribution, or an RBF contribution raise.
	 *
	 * Priced with dualFundingContributionWeight, the SAME formula the channel's
	 * contribution computation applies to derive change (inputs - contribution -
	 * fee), so the selection covers exactly what the channel will charge at
	 * every input count. Sizing this with the splice weight instead
	 * under-reserves on a fragmented wallet, because that estimator includes a
	 * shared 2-of-2 funding input a v2 open funding transaction does not have
	 * (issue #380).
	 *
	 * `topUp` marks an amount that ALREADY covers the contribution's fixed fee
	 * terms because the contribution already holds registered inputs (an RBF
	 * raise, whose shortfall quoteV2RbfContributionChange priced over exactly
	 * those inputs). Such a selection owes only the marginal per-input weight of
	 * the coins it adds; charging a second full contribution would double-count
	 * the fixed terms and refuse a raise the wallet can afford.
	 */
	async selectDualFundingInputs(
		amountSats: bigint,
		feeratePerKw: number,
		initiator: boolean,
		topUp = false,
		opts?: IUtxoSelectionOpts
	): Promise<{ inputs: ISpliceWalletInput[]; changeScript: Buffer }> {
		return this.gatherWalletInputs(
			topUp ? 'v2 open contribution top-up' : 'v2 open contribution',
			(selectedCount) =>
				amountSats +
				spliceFeeSats(
					topUp
						? dualFundingTopUpWeight(selectedCount)
						: dualFundingContributionWeight(selectedCount, initiator),
					feeratePerKw
				),
			false,
			opts
		);
	}

	/**
	 * Shared wallet UTXO selection used by splice-in, v2 funding and fee
	 * bumping.
	 *
	 * Selects confirmed-first, largest-first until the running total covers
	 * `computeTarget(selectedCount)` — recomputed per added input because each
	 * input grows the tx (and thus the fee). Each returned input carries a
	 * signWitness closure so wallet keys never leave this method.
	 */
	private async gatherWalletInputs(
		purpose: string,
		computeTarget: (selectedCount: number) => bigint,
		p2wpkhOnly = false,
		opts?: IUtxoSelectionOpts,
		feeOpts?: IFeeBumpSelectionOpts
	): Promise<{ inputs: ISpliceWalletInput[]; changeScript: Buffer }> {
		return this.runSelection(() =>
			this.gatherWalletInputsLocked(
				purpose,
				computeTarget,
				p2wpkhOnly,
				opts,
				feeOpts
			)
		);
	}

	private async gatherWalletInputsLocked(
		purpose: string,
		computeTarget: (selectedCount: number) => bigint,
		p2wpkhOnly = false,
		opts?: IUtxoSelectionOpts,
		feeOpts?: IFeeBumpSelectionOpts,
		/** Coins an earlier pass of this selection found spent on chain. */
		spentOnChain: ReadonlySet<string> = new Set()
	): Promise<{ inputs: ISpliceWalletInput[]; changeScript: Buffer }> {
		const wallet = this.wallet;
		if (
			!wallet.listUtxos ||
			!wallet.getPrivateKey ||
			!wallet.getChangeAddress ||
			!wallet.electrum.getTransactions
		) {
			throw new Error(
				`wallet does not support ${purpose} (requires listUtxos, getPrivateKey, getChangeAddress and electrum.getTransactions)`
			);
		}

		const excluded = new Set(
			(feeOpts?.excludeTxids ?? []).map((value) => {
				if (!/^[a-f0-9]{64}$/i.test(value))
					throw new Error('Invalid excluded fee transaction');
				return value.toLowerCase();
			})
		);
		const specs = feeOpts?.replacementInputs ?? [],
			protectedInputs = new Set<string>();
		for (const input of specs) {
			if (
				!/^[a-f0-9]{64}$/i.test(input.txid) ||
				excluded.has(input.txid.toLowerCase())
			)
				throw new Error('Forbidden replacement fee input');
			protectedInputs.add(`${input.txid.toLowerCase()}:${input.vout}`);
		}
		const previous = specs.length
			? await this.previousTransactions(
					specs.map((input) => input.txid.toLowerCase())
			  )
			: new Map<string, string>();
		const reused = specs.length
			? await this.restoreFeeBumpInputsLocked(
					specs.map((input) => {
						const raw = previous.get(input.txid.toLowerCase());
						if (!raw)
							throw new Error('Replacement fee previous transaction missing');
						return {
							prevTx: Buffer.from(raw, 'hex'),
							prevOutputIndex: input.vout,
							sequence: input.sequence
						};
					})
			  )
			: [];
		const reusedSum = reused.reduce((sum, input) => sum + input.value, 0n);
		const eligible = (): ISpliceUtxo[] =>
			[
				...this.spendableP2wpkhUtxos(p2wpkhOnly),
				// #2187 Step 6c1 (3.4 with v1.1 SHOULD-2): a fee bump may take a
				// kept coin, after the free ones; none under 'never' (#2187 Step
				// 6c3, 1.2), so a raise after the first takes no other HTLC's.
				...(purpose === 'fee-bump' && feeOpts?.sponsorCoins !== 'never'
					? this.sponsorKeptCoins()
					: [])
			].filter(
				(input) =>
					!excluded.has(input.tx_hash.toLowerCase()) &&
					!protectedInputs.has(`${input.tx_hash}:${input.tx_pos}`) &&
					!spentOnChain.has(`${input.tx_hash}:${input.tx_pos}`) &&
					(!(feeOpts?.confirmedOnly || specs.length > 0) || input.height > 0)
			);
		// A fee bump reads the conversion reservations tolerantly (section 6.3).
		const tolerant = purpose === 'fee-bump';
		await this.prunePledges(protectedInputs, tolerant);
		let candidates = eligible();
		if (
			feeOpts !== undefined &&
			purpose === 'fee-bump' &&
			wallet.refreshWallet &&
			reusedSum +
				candidates.reduce((sum, coin) => sum + BigInt(coin.value), 0n) <
				computeTarget(Math.max(candidates.length + reused.length, 1))
		) {
			const refreshed = await wallet.refreshWallet({});
			if (refreshed.isErr())
				throw unansweredRead(
					new Error(
						`wallet refresh for fee-bump failed: ${
							(refreshed as IResultErr).error.message
						}`
					)
				);
			await this.prunePledges(protectedInputs, tolerant);
			candidates = eligible();
		}

		const network = this.bitcoinJsNetwork();

		const selected: ISpliceUtxo[] = [];
		let selectedSum = reusedSum;
		// Without fee options nothing is reused and the target starts at zero,
		// as it always has, so a refusal reads the same.
		let target =
			feeOpts !== undefined ? computeTarget(Math.max(reused.length, 1)) : 0n;
		// An empty directed list must not degrade into unrestricted greedy
		// selection (issue #572 review): direct provider callers get the same
		// refusal the shared selection entry enforces.
		if (opts?.utxos && opts.utxos.length === 0) {
			throw new Error(
				`directed ${purpose} selection requires at least one named outpoint`
			);
		}
		if (opts?.utxos?.length) {
			// Caller-directed selection (issue #572): every named outpoint is
			// contributed, and a named coin the wallet cannot spend fails the
			// selection outright rather than being silently skipped (the
			// caller named it for a reason, e.g. channelizing that deposit).
			for (const wanted of opts.utxos) {
				// Case-normalized: the public API accepts uppercase hex while
				// the wallet reports lowercase tx_hash values.
				const wantedTxid = wanted.txid.toLowerCase();
				const match = candidates.find(
					(u) => u.tx_hash === wantedTxid && u.tx_pos === wanted.vout
				);
				if (!match) {
					// #2187 Step 6c1 (3.5 with v1.1 SHOULD-3 (b)).
					const named = `${wantedTxid}:${wanted.vout}`;
					if (this.sponsorKept.has(named))
						throw this.sponsorReserved(`${purpose} names ${named}`);
					// Diff review NOTE-3: a held coin is named as held.
					if (this.sponsorHeld.has(named))
						throw new Error(
							`SPONSOR_COINS_RESERVED: the wallet holds ${named} for a channel's close on the chain; ${purpose} names it`
						);
					throw new Error(
						`requested funding utxo not spendable: ${wantedTxid}:${wanted.vout}`
					);
				}
				if (selected.includes(match)) continue;
				selected.push(match);
				selectedSum += BigInt(match.value);
			}
			target = computeTarget(selected.length + reused.length);
			// Without allowTopUp the named coins must carry the whole target;
			// the shared shortfall error below reports the deficit.
			candidates = opts.allowTopUp
				? candidates.filter((u) => !selected.includes(u))
				: [];
		}
		// #2187 Step 6c3 (1.2 with v1.1 NIT-1): the smallest kept coin that
		// pays alone is the whole selection, its change above the dust limit
		// the target counts; with none, or with reused inputs, as without.
		if (
			feeOpts?.sponsorCoins === 'first' &&
			!opts?.utxos?.length &&
			!specs.length
		) {
			const alone = candidates
				.filter((u): boolean =>
					this.sponsorKept.has(`${u.tx_hash}:${u.tx_pos}`)
				)
				.sort((a, b): number => a.value - b.value)
				.find((u): boolean => BigInt(u.value) >= computeTarget(1));
			if (alone) {
				selected.push(alone);
				selectedSum += BigInt(alone.value);
				target = computeTarget(selected.length);
				candidates = [];
			} else {
				// #2187 Step 6c4 (v1.1 item 4): else the fewest kept coins that
				// pay together, the first such run in ascending order of value
				// (then outpoint), since no kept coin of the size pays an anchor
				// child alone. With none, as without the option.
				const kept = candidates
					.filter((u): boolean =>
						this.sponsorKept.has(`${u.tx_hash}:${u.tx_pos}`)
					)
					.sort(
						(a, b): number =>
							a.value - b.value ||
							(`${a.tx_hash}:${a.tx_pos}` < `${b.tx_hash}:${b.tx_pos}` ? -1 : 1)
					);
				const sum = (coins: readonly ISpliceUtxo[]): bigint =>
					coins.reduce((s, u): bigint => s + BigInt(u.value), 0n);
				for (let n = 2; n <= kept.length; n++) {
					if (sum(kept.slice(-n)) < computeTarget(n)) continue;
					// The diff review's NOTE-5: the search is bounded, so a later
					// change to the guard above cannot loop.
					let together: ISpliceUtxo[] | undefined;
					for (let at = 0; at + n <= kept.length && !together; at++)
						if (sum(kept.slice(at, at + n)) >= computeTarget(n))
							together = kept.slice(at, at + n);
					if (!together) continue;
					selected.push(...together);
					selectedSum += sum(together);
					target = computeTarget(selected.length);
					candidates = [];
					break;
				}
			}
		}
		for (const utxo of candidates) {
			if (selectedSum >= target && selected.length + reused.length > 0) break;
			selected.push(utxo);
			selectedSum += BigInt(utxo.value);
			// Each added input grows the tx (and thus the fee) — recompute.
			target = computeTarget(selected.length + reused.length);
			if (selectedSum >= target) break;
		}
		if (selectedSum < target || selected.length + reused.length === 0) {
			// Directed selections filtered the seeded coins out of candidates,
			// so the spendable total is the seeded sum plus what remains.
			const have =
				candidates.reduce((s, u) => s + BigInt(u.value), 0n) +
				(opts?.utxos?.length ? selectedSum : 0n);
			// #2187 Step 6c1 (3.5 with v1.1 SHOULD-3 (a)): a refusal the kept
			// coins would have covered names them.
			if (
				purpose !== 'fee-bump' &&
				this.sponsorKept.size &&
				target <= have + this.sponsorKeptValue()
			)
				throw this.sponsorReserved(
					`${purpose} needs ${target} sat and ${have} sat are free`
				);
			// Issue #2246: coins left out by the chain check are named, and with
			// nothing left at all the refusal says so instead of "need 0 sats"
			// (the target is still 0 with no coin selected).
			const gone = spentOnChain.size
				? `${[...spentOnChain].join(
						', '
				  )} no longer listed unspent by the wallet's server`
				: '';
			if (gone && have === 0n)
				throw new Error(
					`insufficient wallet funds for ${purpose}: the wallet's spendable coins are all spent: ${gone}`
				);
			throw new Error(
				`insufficient wallet funds for ${purpose}: need ${
					target > 0n ? target : 0n
				} sats (amount + fee), have ${have} sats in spendable P2WPKH UTXOs${
					gone ? `; ${gone}` : ''
				}`
			);
		}

		// Issue #2246: the coins a splice-in takes go into a transaction the
		// peer signs with us, and the list they come from is a cache that can
		// still hold a coin the chain has seen spent (an anchor fee bump the
		// lightning side broadcast, confirmed hours ago). Each coin is checked
		// against the chain before anything is pledged. A named coin that is
		// spent is refused by name, with no other coin put in its place; any
		// other is left out and the selection runs again without it.
		if (purpose === 'splice-in') {
			const spent = await this.coinsSpentOnChain(purpose, selected);
			if (spent.size > 0) {
				const named = new Set(
					(opts?.utxos ?? [])
						.map((w): string => `${w.txid.toLowerCase()}:${w.vout}`)
						.filter((key): boolean => spent.has(key))
				);
				if (named.size > 0)
					throw new Error(
						`requested funding utxo not spendable: ${[...named].join(
							', '
						)} no longer listed unspent by the wallet's server`
					);
				// Each pass leaves out at least one coin more, so this ends.
				return this.gatherWalletInputsLocked(
					purpose,
					computeTarget,
					p2wpkhOnly,
					opts,
					feeOpts,
					new Set([...spentOnChain, ...spent])
				);
			}
		}

		// Fetch the raw previous transactions in one batch.
		const txResult: IResult = selected.length
			? await wallet.electrum.getTransactions({
					txHashes: selected.map((u) => ({ tx_hash: u.tx_hash }))
			  })
			: ({
					isErr: () => false,
					isOk: () => true,
					value: { data: [] }
			  } as IResultOk<{ data: [] }>);
		if (txResult.isErr()) {
			throw unansweredRead(
				new Error(
					`failed to fetch ${purpose} prev txs: ${
						(txResult as IResultErr).error.message
					}`
				)
			);
		}
		const txData = (
			txResult as IResultOk<{
				data: Array<{
					data: { tx_hash: string };
					result: { hex?: string; txid?: string };
				}>;
			}>
		).value;
		const hexByTxid = new Map<string, string>();
		for (const entry of txData.data || []) {
			const txid = entry.result?.txid || entry.data?.tx_hash;
			if (txid && entry.result?.hex) hexByTxid.set(txid, entry.result.hex);
		}

		const inputs: ISpliceWalletInput[] = [
			...reused,
			...selected.map((utxo) => {
				const hex = hexByTxid.get(utxo.tx_hash);
				if (!hex) {
					throw new Error(
						`missing raw tx for ${purpose} input ${utxo.tx_hash}`
					);
				}
				return this.walletInput(utxo, hex, purpose);
			})
		];

		// A sweep that passed fee options spends P2WPKH fee coins and takes its
		// change the same way. Every other caller asks as it always has.
		const changeRes =
			feeOpts !== undefined && p2wpkhOnly
				? await wallet.getChangeAddress(EAddressType.p2wpkh)
				: await wallet.getChangeAddress();
		if (changeRes.isErr()) {
			throw new Error(
				`failed to get change address: ${
					(changeRes as IResultErr).error.message
				}`
			);
		}
		const changeAddress = (changeRes as IResultOk<{ address: string }>).value
			.address;
		const changeScript = bitcoin.address.toOutputScript(changeAddress, network);

		// Pledge every selected coin: it now belongs to a funding negotiation
		// whose tx may not broadcast for a while, and no concurrent funding
		// (this method OR wallet.send) may double-spend it in the meantime.
		const acquired: Array<{ txid: string; vout: number }> = [];
		try {
			for (const coin of selected) {
				await this.pledgeOrThrow(
					coin.tx_hash,
					coin.tx_pos,
					purpose !== 'fee-bump'
				);
				acquired.push({ txid: coin.tx_hash, vout: coin.tx_pos });
				// #2187 Step 6c1 (3.4 with v1.1 SHOULD-2): a kept coin a fee bump
				// took is an ordinary selection pledge now.
				if (this.sponsorKept.delete(`${coin.tx_hash}:${coin.tx_pos}`))
					this.renewedPledges.delete(`${coin.tx_hash}:${coin.tx_pos}`);
			}
		} catch (error) {
			// Selection still owns the lock. Reused inputs were never added to this list.
			await this.releaseInputPledgesLocked(acquired);
			throw error;
		}

		return { inputs, changeScript };
	}

	/**
	 * Issue #2246: the coins of `coins` that the server no longer lists
	 * unspent. Only a coin the wallet holds as confirmed is judged: servers
	 * list mempool outputs inconsistently, so an unconfirmed coin's absence
	 * proves nothing (the reading of #311's remote input check). A wallet
	 * that cannot be asked judges none, as before. A read that fails throws,
	 * as a prev tx fetch that fails does: the selection cannot vouch for
	 * coins it could not check.
	 */
	private async coinsSpentOnChain(
		purpose: string,
		coins: readonly ISpliceUtxo[]
	): Promise<Set<string>> {
		const electrum = this.wallet.electrum;
		const confirmed = coins.filter((u): boolean => u.height > 0);
		if (!electrum.listUnspentAddressScriptHashes || confirmed.length === 0)
			return new Set();
		const network = this.bitcoinJsNetwork();
		const addresses: Parameters<
			NonNullable<IWalletLike['electrum']['listUnspentAddressScriptHashes']>
		>[0]['addresses'] = {};
		for (const u of confirmed) {
			const script = bitcoin.address.toOutputScript(u.address, network);
			const scriptHash = Buffer.from(bitcoin.crypto.sha256(script))
				.reverse()
				.toString('hex');
			// Only the script hash is asked for. A failed entry comes back in
			// the error text, which reaches node:error and the logs, so the
			// coin's path, address and key are not sent (as
			// ElectrumBackend.listUnspent does).
			addresses[scriptHash] = {
				index: 0,
				path: '',
				address: '',
				scriptHash,
				publicKey: ''
			};
		}
		// Every entry must answer: a script left out would read as spent.
		const read = await electrum.listUnspentAddressScriptHashes({
			addresses,
			rejectFailedEntries: true
		});
		const listed = read.isErr()
			? undefined
			: (
					read as IResultOk<{
						utxos?: Array<{ tx_hash: string; tx_pos: number }>;
					}>
			  ).value?.utxos;
		if (!Array.isArray(listed))
			throw new Error(
				`failed to check ${purpose} inputs against the chain: ${
					read.isErr()
						? (read as IResultErr).error.message
						: 'no unspent list in the answer'
				}`
			);
		const unspent = new Set(
			listed.map((u): string => `${u.tx_hash.toLowerCase()}:${u.tx_pos}`)
		);
		// Compared in lowercase, as the server answers, but returned in the
		// cache's own form: the left-out filter matches on that form, which
		// is what makes the reselection end.
		return new Set(
			confirmed
				.filter(
					(u): boolean => !unspent.has(`${u.tx_hash.toLowerCase()}:${u.tx_pos}`)
				)
				.map((u): string => `${u.tx_hash}:${u.tx_pos}`)
		);
	}

	/** Recover only the selected funding outpoints. Reading an existing outgoing message needs no wallet. */
	async resolveFinalOpeningInputs(
		candidate: IFinalOpeningCandidate,
		terms?: IFinalOpeningTerms
	): Promise<FinalFundingWitnessSigner> {
		const retained: IFinalOpeningCandidate = JSON.parse(
			validateFinalOpening(candidate).encoded
		);
		const { tx, prevouts, local } = finalFundingInputs(retained);
		const limits = terms
			? [terms.localDustLimitSatoshis, terms.remoteDustLimitSatoshis]
			: [];
		if (
			limits.some(
				(v) =>
					!Number.isSafeInteger(v) ||
					v < MIN_DUST_LIMIT_SATOSHIS ||
					v > MAX_DUST_LIMIT_SATOSHIS
			)
		)
			throw new Error('Invalid opening change dust limit');
		const dust = BigInt(Math.max(Number(DUST_LIMIT_SATS), ...limits));
		const change = tx.outs.filter(
			(_, i) =>
				i !== retained.fundingOutputIndex &&
				(BigInt(retained.outputSerialIds[i]) % 2n === 0n) ===
					retained.isInitiator
		);
		const fee =
			local.reduce((v, i) => v + prevouts.values[i], 0n) -
			BigInt(retained.localContributionSats) -
			change.reduce((v, out) => v + BigInt(out.value), 0n);
		const feeShare = local.length
			? spliceFeeSats(
					dualFundingContributionWeight(local.length, retained.isInitiator),
					retained.fundingFeeratePerKw
			  )
			: 0n;
		if (fee > feeShare + (change.length || !local.length ? 0n : dust - 1n))
			throw new Error(
				'Final opening spends more than the local contribution and its fee share'
			);
		return this.finalFundingSigner(
			tx,
			prevouts,
			local,
			change,
			retained.inputs.map((i) => i.prevTxHex)
		);
	}

	async resolveFinalSpliceInputs(
		request: import('../channel/final-splice-session').ISpliceSignatureRequest
	): Promise<FinalFundingWitnessSigner> {
		const { candidate: c, intent } = request;
		const tx = c.tx.clone();
		const inputs = c.localInputs.map((index) => {
			const v = tx.ins[index];
			const source = intent.inputs.find(
				(i) =>
					i.vout === v.index &&
					bitcoin.Transaction.fromHex(i.prevTxHex).getHash().equals(v.hash) &&
					i.sequence === v.sequence
			);
			if (!source)
				throw new Error('Splice signer refused an unselected wallet outpoint');
			return source;
		});
		if (inputs.length !== intent.inputs.length)
			throw new Error('Splice omitted a selected wallet input');
		const scripts = tx.ins.map((_, i) => {
			const pos = c.localInputs.indexOf(i);
			return pos < 0 ? '' : inputs[pos].prevTxHex;
		});
		const change =
			BigInt(intent.localDelta) > 0n
				? intent.outputs.map((o) => ({ script: Buffer.from(o.script, 'hex') }))
				: [];
		return this.finalFundingSigner(
			tx,
			{
				scripts: c.scripts.map((b) => Buffer.from(b)),
				values: c.values.map(BigInt)
			},
			[...c.localInputs],
			change,
			scripts,
			request.spent
		);
	}

	private finalFundingSigner(
		tx: bitcoin.Transaction,
		prevouts: { scripts: Buffer[]; values: bigint[] },
		local: number[],
		change: readonly { script: Buffer }[],
		inputHex: string[],
		spent: readonly number[] = []
	): Promise<FinalFundingWitnessSigner> {
		const expectedHex = tx.toHex();
		const checkWallet = (): ISpliceUtxo[] => {
			const wallet = this.wallet;
			if (!wallet.listUtxos || !wallet.getAddressFromScriptHash)
				throw new Error('Final opening requires wallet ownership lookup');
			if (
				local.length &&
				(!wallet.getPrivateKey ||
					!wallet.listFrozenUtxos ||
					!wallet.isUtxoFrozen)
			)
				throw new Error('Final opening requires pledged wallet inputs');
			const network = this.bitcoinJsNetwork();
			const descriptor = (
				script: Buffer
			): ReturnType<NonNullable<IWalletLike['getAddressFromScriptHash']>> => {
				const owned = wallet.getAddressFromScriptHash!(
					bitcoin.crypto.sha256(script).reverse().toString('hex')
				);
				if (!owned) return undefined;
				const pubkey = Buffer.from(owned.publicKey, 'hex');
				const kind = scriptKind(script);
				const derived =
					kind === 'p2tr'
						? bitcoin.payments.p2tr({
								internalPubkey: pubkey.subarray(1),
								network
						  }).output
						: kind === 'p2wpkh'
						? bitcoin.payments.p2wpkh({ pubkey, network }).output
						: undefined;
				if (
					!derived?.equals(script) ||
					!bitcoin.address.toOutputScript(owned.address, network).equals(script)
				)
					throw new Error(
						'Final opening script does not match wallet derivation'
					);
				return owned;
			};
			for (const out of change) {
				if (!descriptor(out.script))
					throw new Error('Final opening change does not belong to the wallet');
			}
			const listed = wallet.listUtxos();
			const freezes = wallet.listFrozenUtxos?.() ?? [];
			const coins: ISpliceUtxo[] = [];
			for (const [i, input] of tx.ins.entries()) {
				const hash = Buffer.from(input.hash).reverse().toString('hex');
				const coin = listed.find(
					(c) => c.tx_hash === hash && c.tx_pos === input.index
				);
				const owned = descriptor(prevouts.scripts[i]);
				if (!local.includes(i)) {
					if (owned || coin)
						throw new Error('Peer funding input belongs to the wallet');
					continue;
				}
				if (owned && !coin && spent.includes(i)) {
					// The wallet lists it no more, and has let its pledge go. What it had
					// of it is in the transaction that the splice was started with.
					const { value, script } = bitcoin.Transaction.fromHex(inputHex[i])
						.outs[input.index];
					if (
						value !== Number(prevouts.values[i]) ||
						!script.equals(prevouts.scripts[i])
					)
						throw new Error('Spent splice input differs from its record');
					coins.push({
						...owned,
						tx_hash: hash,
						tx_pos: input.index,
						value,
						height: 0
					});
					continue;
				}
				if (
					!owned ||
					!coin ||
					coin.value !== Number(prevouts.values[i]) ||
					coin.address !== owned.address ||
					coin.publicKey !== owned.publicKey ||
					coin.path !== owned.path
				)
					throw new Error(
						'Final opening input is missing its original wallet derivation or amount'
					);
				const frozen = freezes.find(
					(f) => f.tx_hash === hash && f.tx_pos === input.index
				);
				if (
					frozen?.freezeTag !== WalletFundingProvider.PLEDGE_TAG ||
					!wallet.isUtxoFrozen!(hash, input.index)
				)
					throw new Error('Final opening input is missing its funding pledge');
				coins.push(coin);
			}
			return coins;
		};
		return this.runSelection(async () => {
			checkWallet();
			return (unsigned, indices, provided) => {
				if (
					unsigned.toHex() !== expectedHex ||
					indices.length !== local.length ||
					!local.every((index, n) => indices[n] === index) ||
					provided.scripts.length !== prevouts.scripts.length ||
					provided.values.length !== prevouts.values.length ||
					!prevouts.scripts.every(
						(s, i) =>
							s.equals(provided.scripts[i]) &&
							prevouts.values[i] === provided.values[i]
					)
				)
					throw new Error(
						'Funding signer received a different transaction or prevouts'
					);
				const coins = checkWallet();
				return local.map((index, n) =>
					this.walletInput(
						coins[n],
						inputHex[index],
						'final opening',
						tx.ins[index].sequence
					).signWitness(tx, index, prevouts.values[index], prevouts)
				);
			};
		});
	}

	private walletInput(
		utxo: ISpliceUtxo,
		hex: string,
		purpose: string,
		sequence = 0xfffffffd
	): ISpliceWalletInput {
		const wallet = this.wallet,
			network = this.bitcoinJsNetwork();
		const keyPair = getECPair().fromWIF(
			wallet.getPrivateKey!(utxo.path),
			network
		);
		const pubkey = Buffer.from(keyPair.publicKey);
		if (pubkey.toString('hex') !== utxo.publicKey) {
			throw new Error(
				`derived key mismatch for ${purpose} input ${utxo.tx_hash}:${utxo.tx_pos}`
			);
		}
		const privKey = Buffer.from(keyPair.privateKey!);
		const outputScript = bitcoin.address.toOutputScript(utxo.address, network);
		const kind = scriptKind(outputScript);

		const base = {
			prevTx: Buffer.from(hex, 'hex'),
			prevOutputIndex: utxo.tx_pos,
			value: BigInt(utxo.value),
			sequence,
			confirmed: utxo.height > 0
		};

		if (kind === 'p2tr') {
			// BIP 86 key-path spend: sign with the taproot-tweaked key over
			// the BIP 341 sighash, which commits to every input's prevout.
			// BOLT 2 requires SIGHASH_ALL on every tx_signatures signature,
			// so the explicit 65-byte form is emitted rather than the
			// 64-byte SIGHASH_DEFAULT shorthand (identical coverage, but
			// the interactive-tx rule names ALL and peers may enforce it).
			const tweakedPriv = taprootTweakPrivateKey(privKey, pubkey);
			return {
				...base,
				signWitness: (
					tx: bitcoin.Transaction,
					inputIndex: number,
					_value: bigint,
					prevouts?: { scripts: Buffer[]; values: bigint[] }
				): Buffer[] => {
					if (!prevouts) {
						throw new Error(
							'P2TR input needs the full prevout set to sign (BIP 341)'
						);
					}
					const sighash = tx.hashForWitnessV1(
						inputIndex,
						prevouts.scripts,
						prevouts.values.map((v) => Number(v)),
						bitcoin.Transaction.SIGHASH_ALL
					);
					return [
						Buffer.concat([
							Buffer.from(ecc.signSchnorr(sighash, tweakedPriv)),
							Buffer.from([bitcoin.Transaction.SIGHASH_ALL])
						])
					];
				}
			};
		}

		const scriptCode = bitcoin.payments.p2pkh({ pubkey, network }).output!;
		return {
			...base,
			signWitness: (
				tx: bitcoin.Transaction,
				inputIndex: number,
				value: bigint
			): Buffer[] => {
				const sighash = tx.hashForWitnessV0(
					inputIndex,
					scriptCode,
					Number(value),
					bitcoin.Transaction.SIGHASH_ALL
				);
				const sig64 = Buffer.from(ecc.sign(sighash, privKey));
				const der = bitcoin.script.signature.encode(
					sig64,
					bitcoin.Transaction.SIGHASH_ALL
				);
				return [der, pubkey];
			}
		};
	}

	private async previousTransactions(
		txids: readonly string[]
	): Promise<Map<string, string>> {
		if (!this.wallet.electrum.getTransactions)
			throw new Error('Fee input transaction lookup is unavailable');
		const result = await this.wallet.electrum.getTransactions({
			txHashes: [...new Set(txids)].map((tx_hash) => ({ tx_hash }))
		});
		if (result.isErr())
			throw new Error('Failed to fetch replacement fee input transactions');
		const entries =
			(
				result as IResultOk<{
					data: Array<{
						data?: { tx_hash?: string };
						result?: { hex?: string; txid?: string };
					}>;
				}>
			).value.data ?? [];
		const transactions = new Map<string, string>();
		for (const entry of entries) {
			const hex = entry.result?.hex;
			if (!hex) continue;
			const transaction = bitcoin.Transaction.fromHex(hex);
			const identity = entry.result?.txid ?? entry.data?.tx_hash;
			if (identity && transaction.getId() !== identity.toLowerCase())
				throw new Error('Replacement fee transaction identity mismatch');
			transactions.set(transaction.getId(), hex);
		}
		return transactions;
	}

	/**
	 * Whether the wallet's server knows each transaction it answered about:
	 * it sent the transaction, or said it has no such transaction. One of a
	 * batch whose answer failed, which the wallet drops from what it
	 * returns, is left out, since the server did not say.
	 */
	private async knownTransactions(
		txids: readonly string[]
	): Promise<Map<string, boolean>> {
		if (!this.wallet.electrum.getTransactions)
			throw new Error('Fee input transaction lookup is unavailable');
		const result = await this.wallet.electrum.getTransactions({
			txHashes: [...new Set(txids)].map((tx_hash) => ({ tx_hash }))
		});
		if (result.isErr()) throw new Error('Failed to look up fee transactions');
		const entries =
			(
				result as IResultOk<{
					data: Array<{
						data?: { tx_hash?: string };
						result?: { hex?: string; txid?: string };
						error?: { message?: string };
					}>;
				}>
			).value.data ?? [];
		const known = new Map<string, boolean>();
		for (const entry of entries) {
			const identity = (
				entry.result?.txid ?? entry.data?.tx_hash
			)?.toLowerCase();
			if (!identity) continue;
			const hex = entry.result?.hex;
			if (hex) {
				if (bitcoin.Transaction.fromHex(hex).getId() !== identity)
					throw new Error('Fee transaction identity mismatch');
				known.set(identity, true);
			} else if (
				!entry.error ||
				/No such mempool or blockchain transaction|Invalid tx hash/.test(
					entry.error.message ?? ''
				)
			)
				known.set(identity, false);
		}
		return known;
	}

	async restoreFeeBumpInputs(
		inputs: readonly {
			prevTx: Buffer;
			prevOutputIndex: number;
			sequence: number;
		}[],
		opts?: { spentBy?: readonly string[]; unsent?: true }
	): Promise<ISpliceWalletInput[]> {
		const spentBy = opts?.spentBy;
		// #2187 Step 6b2 (section 3, v1.1 SHOULD-2): an empty list is as none.
		if (spentBy?.length || opts?.unsent)
			return this.runSelection(
				(): Promise<ISpliceWalletInput[]> =>
					this.restoreSpentFeeBumpInputsLocked(
						inputs,
						spentBy ?? [],
						opts?.unsent
					)
			);
		return this.runSelection(() => this.restoreFeeBumpInputsLocked(inputs));
	}

	/**
	 * #2187 Step 6b2 (section 3 with v1.1 MUST-1 and SHOULD-2): the inputs a
	 * named unconfirmed wallet transaction already spends, so the caller can
	 * sign a replacement of it. Only a coin the wallet does not list, spent
	 * by a named transaction (as the server returns it) whose every output
	 * pays a P2WPKH the wallet derives and of which the wallet lists an
	 * output; an owned pledge only when the rule holds it (#2187 Step 6c3).
	 * Nothing is pledged or renewed: the next prune would drop a coin the
	 * wallet does not list. With `unsent` no transaction is asked for: the
	 * inputs spend what the caller has yet to send.
	 */
	private async restoreSpentFeeBumpInputsLocked(
		inputs: readonly {
			prevTx: Buffer;
			prevOutputIndex: number;
			sequence: number;
		}[],
		spentBy: readonly string[],
		unsent = false
	): Promise<ISpliceWalletInput[]> {
		const derive = this.wallet.getAddressFromScriptHash?.bind(this.wallet);
		if (!derive || !this.wallet.getPrivateKey)
			throw new Error('Wallet fee input restoration is unavailable');
		const refused = (): Error =>
			new Error('Replacement fee input is not an owned pledge');
		const owned = (script: Buffer): boolean => {
			if (scriptKind(script) !== 'p2wpkh') return false;
			const found = derive(
				Buffer.from(bitcoin.crypto.sha256(script)).reverse().toString('hex')
			);
			try {
				return (
					!!found &&
					bitcoin.address
						.toOutputScript(found.address, this.bitcoinJsNetwork())
						.equals(script)
				);
			} catch {
				return false;
			}
		};
		// A wallet that lists nothing has not loaded: it cannot say a coin left.
		const listed = this.wallet.listUtxos?.() ?? [];
		if (!listed.length) throw refused();
		const live = new Set(listed.map((u): string => `${u.tx_hash}:${u.tx_pos}`));
		// #2187 Step 6c3 (1.4 with v1.1 SHOULD-1): a listed coin restores only
		// as this provider's owned pledge the rule holds for an asset HTLC
		// claim (a dropped child's coin). Decided before the server's lookup,
		// which only the other inputs need, so a server fault never reads a
		// held coin as gone. The diff review's NOTE-3: a freeze under another
		// tag is the user's, honoured as the owned-pledge restore honours it.
		// A claim holds its coins from the moment it is on record, which the
		// last prune can be too old to know.
		const held = inputs.map((input): boolean => {
			try {
				const txid = bitcoin.Transaction.fromBuffer(input.prevTx).getId(),
					vout = input.prevOutputIndex,
					key = `${txid}:${vout}`;
				const frozen = this.wallet
					.listFrozenUtxos?.()
					.find(
						(coin): boolean => coin.tx_hash === txid && coin.tx_pos === vout
					);
				return (
					live.has(key) &&
					(this.sponsorHeld.has(key) || this.heldSponsorCoins().has(key)) &&
					this.pledged.has(key) &&
					this.ownedFreezes.has(key) &&
					this.wallet.isUtxoFrozen?.(txid, vout) === true &&
					(!frozen ||
						frozen.freezeTag ===
							(this.fixedOutputFeePool?.reservationTag(txid, vout) ??
								WalletFundingProvider.PLEDGE_TAG))
				);
			} catch {
				return false;
			}
		});
		// #2187 Step 6b2 (diff review NOTE-6): only the transactions named,
		// whatever else the server's answer carries.
		const ids = new Set(spentBy.map((txid): string => txid.toLowerCase()));
		let named: bitcoin.Transaction[] = [];
		if (!unsent && held.includes(false))
			try {
				named = [...(await this.previousTransactions(spentBy)).values()]
					.map((hex): bitcoin.Transaction => bitcoin.Transaction.fromHex(hex))
					.filter(
						(tx): boolean =>
							ids.has(tx.getId()) &&
							tx.outs.every((o): boolean => owned(o.script)) &&
							// A server may still serve a transaction that left the
							// mempool; the wallet lists an output of one that stands.
							tx.outs.some((_, n): boolean => live.has(`${tx.getId()}:${n}`))
					);
			} catch {
				throw refused();
			}
		const unique = new Set<string>();
		return inputs.map((input, n): ISpliceWalletInput => {
			if (
				!Number.isInteger(input.prevOutputIndex) ||
				input.prevOutputIndex < 0 ||
				!Number.isInteger(input.sequence) ||
				input.sequence < 0 ||
				input.sequence > 0xffffffff
			)
				throw new Error('Invalid replacement fee input');
			const transaction = bitcoin.Transaction.fromBuffer(input.prevTx),
				txid = transaction.getId(),
				key = `${txid}:${input.prevOutputIndex}`,
				previous = transaction.outs[input.prevOutputIndex];
			if (unique.has(key)) throw new Error('Duplicate replacement fee input');
			unique.add(key);
			if (!previous || scriptKind(previous.script) !== 'p2wpkh')
				throw new Error('Replacement fee input is not P2WPKH');
			if (
				!held[n] &&
				(live.has(key) ||
					(!unsent &&
						!named.some((tx): boolean =>
							tx.ins.some(
								(i): boolean =>
									i.index === input.prevOutputIndex &&
									Buffer.from(i.hash).reverse().toString('hex') === txid
							)
						)))
			)
				throw refused();
			const descriptor = derive(
				Buffer.from(bitcoin.crypto.sha256(previous.script))
					.reverse()
					.toString('hex')
			);
			if (!descriptor || !owned(previous.script))
				throw new Error('Replacement fee input has no owned derivation');
			const signer = this.walletInput(
				{
					...descriptor,
					tx_hash: txid,
					tx_pos: input.prevOutputIndex,
					value: previous.value,
					height: 0
				},
				transaction.toHex(),
				'replacement fee',
				input.sequence
			);
			if (
				!bitcoin.payments
					.p2wpkh({ pubkey: Buffer.from(descriptor.publicKey, 'hex') })
					.output!.equals(previous.script)
			)
				throw new Error('Replacement fee input key does not match its prevout');
			return signer;
		});
	}

	private async restoreFeeBumpInputsLocked(
		inputs: readonly {
			prevTx: Buffer;
			prevOutputIndex: number;
			sequence: number;
		}[]
	): Promise<ISpliceWalletInput[]> {
		if (!this.wallet.getAddressFromScriptHash || !this.wallet.getPrivateKey)
			throw new Error('Wallet fee input restoration is unavailable');
		this.adoptStalePledges();
		const unique = new Set<string>();
		const restored = inputs.map((input) => {
			if (
				!Number.isInteger(input.prevOutputIndex) ||
				input.prevOutputIndex < 0 ||
				!Number.isInteger(input.sequence) ||
				input.sequence < 0 ||
				input.sequence > 0xffffffff
			)
				throw new Error('Invalid replacement fee input');
			const transaction = bitcoin.Transaction.fromBuffer(input.prevTx),
				txid = transaction.getId(),
				key = `${txid}:${input.prevOutputIndex}`,
				previous = transaction.outs[input.prevOutputIndex];
			if (unique.has(key)) throw new Error('Duplicate replacement fee input');
			unique.add(key);
			if (!previous || scriptKind(previous.script) !== 'p2wpkh')
				throw new Error('Replacement fee input is not P2WPKH');
			const frozen = this.wallet
				.listFrozenUtxos?.()
				.find(
					(coin) =>
						coin.tx_hash === txid && coin.tx_pos === input.prevOutputIndex
				);
			if (
				!this.pledged.has(key) ||
				!this.ownedFreezes.has(key) ||
				this.wallet.isUtxoFrozen?.(txid, input.prevOutputIndex) !== true ||
				(frozen &&
					frozen.freezeTag !==
						(this.fixedOutputFeePool?.reservationTag(
							txid,
							input.prevOutputIndex
						) ?? WalletFundingProvider.PLEDGE_TAG))
			)
				throw new Error('Replacement fee input is not an owned pledge');
			const descriptor = this.wallet.getAddressFromScriptHash!(
				Buffer.from(bitcoin.crypto.sha256(previous.script))
					.reverse()
					.toString('hex')
			);
			if (
				!descriptor ||
				!bitcoin.address
					.toOutputScript(descriptor.address, this.bitcoinJsNetwork())
					.equals(previous.script)
			)
				throw new Error('Replacement fee input has no owned derivation');
			const utxo: ISpliceUtxo = {
				...descriptor,
				tx_hash: txid,
				tx_pos: input.prevOutputIndex,
				value: previous.value,
				height: 0
			};
			const signer = this.walletInput(
				utxo,
				transaction.toHex(),
				'replacement fee',
				input.sequence
			);
			if (
				!bitcoin.payments
					.p2wpkh({ pubkey: Buffer.from(descriptor.publicKey, 'hex') })
					.output!.equals(previous.script)
			)
				throw new Error('Replacement fee input key does not match its prevout');
			return signer;
		});
		for (const input of inputs) {
			const txid = bitcoin.Transaction.fromBuffer(input.prevTx).getId();
			const refused = await this.renewRetainedPledge(
				txid,
				input.prevOutputIndex
			);
			if (refused)
				throw new Error(`Replacement fee pledge renewal failed: ${refused}`);
		}
		return restored;
	}

	/**
	 * Map the wallet's network name to a bitcoinjs-lib network.
	 */
	private bitcoinJsNetwork(): bitcoin.Network {
		switch (this.wallet.network) {
			case 'bitcoin':
				return bitcoin.networks.bitcoin;
			case 'testnet':
				return bitcoin.networks.testnet;
			// Signet shares testnet's address prefixes and WIF version.
			case 'signet':
				return bitcoin.networks.testnet;
			case 'regtest':
				return bitcoin.networks.regtest;
			default:
				return bitcoin.networks.regtest;
		}
	}

	/**
	 * Detect the bitcoin network from a bech32 address prefix.
	 */
	private detectNetwork(address: string): bitcoin.Network {
		if (address.startsWith('bc1')) return bitcoin.networks.bitcoin;
		if (address.startsWith('tb1')) return bitcoin.networks.testnet;
		if (address.startsWith('bcrt1')) return bitcoin.networks.regtest;
		return bitcoin.networks.regtest;
	}
}
