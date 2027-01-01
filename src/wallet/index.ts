import * as bitcoin from 'bitcoinjs-lib';
import type { Network as BitcoinJsNetwork } from 'bitcoinjs-lib';
import type { BIP32Interface } from 'bip32';
import { bip32 } from '../utils/ecc-apis';
import cloneDeep from 'lodash.clonedeep';

import type {
	IAddress,
	IAddresses,
	IBalanceBreakdown,
	IBoost,
	IBoostedTransaction,
	IBoostedTransactions,
	IBoostRes,
	IBtInfo,
	IBuildPsbtArgs,
	IBuildPsbtResponse,
	IImportSignedPsbtResponse,
	ICanBoostResponse,
	ICreateSignedTransactionArgs,
	ICustomGetAddress,
	ICustomGetScriptHash,
	IExportDescriptorsResponse,
	IExportedDescriptor,
	IFormattedTransaction,
	IFormattedTransactions,
	IGenerateAddresses,
	IGenerateAddressesResponse,
	IGetAddress,
	IGetAddressBalanceRes,
	IGetAddressByPath,
	IGetAddressHistoryResponse,
	IGetAddressesFromPrivateKey,
	IGetAddressResponse,
	IGetFeeEstimatesResponse,
	IGetNextAvailableAddressResponse,
	IGetUtxosResponse,
	IHeader,
	IIndexedOutpoint,
	IKeyDerivationPath,
	IMultisigCosigner,
	IMultisigOptions,
	IMultisigWallet,
	InputData,
	IOnchainFees,
	IOutpoint,
	IOutput,
	IPrivateKeyInfo,
	IRbfData,
	ISendTransaction,
	ISendTx,
	ISetupTransaction,
	ISignedTransaction,
	ISweepPrivateKey,
	ISweepPrivateKeyRes,
	ITransaction,
	ITxHash,
	IUtxo,
	IVout,
	IWallet,
	IWalletData,
	IWatchOnlyWallet,
	Net,
	TAddressIndexInfo,
	TAddressLabels,
	TAddressScan,
	TAddressTypeContent,
	TFeeEstimationSource,
	TGapLimitOptions,
	TGetData,
	TGetTotalFeeObj,
	Tls,
	TMessageDataMap,
	TOnMessage,
	TProcessUnconfirmedTransactions,
	TServer,
	TSetData,
	TSetTransactionChanges,
	TSetupTransactionResponse,
	TTransactionChanges,
	TTransactionMessage,
	TTxDetails,
	TTxResult,
	TUnspentAddressScriptHashData,
	TWalletDataKeys,
	TWalletStorageKey
} from '../types';
import {
	EAddressType,
	EBoostType,
	ECoinSelectPreference,
	EFeeId,
	EPaymentType,
	EScanningStrategy
} from '../types';
import { Network, toBitcoinJsNetwork, toElectrumNetwork } from '../network';
import type { IKeyOrigin, Result } from '../utils';
import {
	appendDescriptorChecksum,
	BoostError,
	buildSortedMultisigPaymentFromKeys,
	clampFeeRate,
	createOpReturnScript,
	decodeOpReturnMessage,
	err,
	EWalletErrorCode,
	filterAddressesObjForGapLimit,
	formatKeyDerivationPath,
	generateWalletId,
	getAddressesFromPrivateKey,
	getAddressFromKeyPair,
	getAddressIndexDiff,
	getAddressTypeFromPath,
	getDataFallback,
	getDefaultWalletData,
	getDefaultWalletDataKeys,
	getDustThreshold,
	getHighestUsedIndexFromTxHashes,
	getKeyDerivationPath,
	getKeyDerivationPathObject,
	getKeyDerivationPathString,
	getScriptHash,
	getSeed,
	getWalletDataStorageKey,
	hasUntrimmedInputs,
	isPositive,
	MultisigSpendError,
	normalizeKeyOrigin,
	objectKeys,
	objectsMatch,
	ok,
	parseBip48Path,
	parseExtendedPublicKey,
	removeDustUtxos,
	shuffleArray,
	trimInputs,
	validateAddress,
	validateMnemonic,
	validatePsbtSignature,
	WatchOnlySigningError
} from '../utils';
import {
	addressTypes,
	defaultFeesShape,
	defaultWalletData,
	getAddressTypeContent,
	getAddressTypes,
	getDefaultSendTransaction
} from '../shapes';
import { Electrum } from '../electrum';
import { Transaction } from '../transaction';
import {
	COINBASE_MATURITY,
	GAP_LIMIT,
	GAP_LIMIT_CHANGE,
	MAX_CACHED_BRANCHES,
	MAX_REMEMBERED_PREVOUTS,
	MAX_REMEMBERED_PSBT_BUILDS,
	STOP_REFRESH_WAIT_MS,
	TRANSACTION_DEFAULTS
} from './constants';
import { btcToSats } from '../utils/conversion';
import { derivePathCached } from '../utils/derive-path-cached';
import type { ILogger } from '../logger';
import { createConsoleLogger } from '../logger';
import { registerLiveWallet } from './live-data';
import { CoinControl } from './coin-control';

type TAddressLookup = {
	maps: (IAddresses | undefined)[];
	byScriptHash: Map<string, IAddress>;
	addresses: Set<string>;
	changeAddresses: Set<string>;
};

type TCosigner = {
	node: BIP32Interface;
	isOurs: boolean;
	keyOrigin?: IKeyOrigin;
	// The node's change-level children, for derivePathCached.
	branches: Map<string, BIP32Interface>;
};

type TRefreshOptions = {
	scanAllAddresses?: boolean;
	additionalAddresses?: string[];
	force?: boolean;
	onStart?: () => void;
};

// Each BTC field of a formatted transaction and the sats field beside it.
const SATS_FIELDS = [
	['totalInputValue', 'totalInputSats'],
	['matchedInputValue', 'matchedInputSats'],
	['totalOutputValue', 'totalOutputSats'],
	['matchedOutputValue', 'matchedOutputSats'],
	['fee', 'feeSats'],
	['value', 'valueSats']
] as const;

/**
 * Whether a coinbase output confirmed at `height` can be spent in the block
 * after `tip`, the earliest one a transaction sent now can confirm in.
 */
const coinbaseSpendable = (height: number, tip: number): boolean =>
	tip + 1 - height >= COINBASE_MATURITY;

/**
 * Freezes value and every plain object and array it holds, and returns it.
 * Class instances such as key pairs are left as they are: they cache derived
 * keys on themselves, and frozen they would throw doing it.
 */
const deepFreeze = <T>(value: T): T => {
	if (typeof value !== 'object' || value === null || Object.isFrozen(value)) {
		return value;
	}
	const proto: unknown = Object.getPrototypeOf(value);
	if (!Array.isArray(value) && proto !== Object.prototype && proto !== null) {
		return value;
	}
	Object.freeze(value);
	for (const child of Object.values(value)) deepFreeze(child);
	return value;
};

/**
 * What one queued write stores: a whole value, or, for the transaction map on
 * an adapter with setTransactionChanges, the records changed since the write
 * before it.
 */
type TWalletWrite =
	| { data: IWalletData[keyof IWalletData] }
	| { changes: TTransactionChanges };

/** The one write that leaves storage as `older` and then `newer` would. */
const mergeWrites = (
	older: TWalletWrite,
	newer: TWalletWrite
): TWalletWrite => {
	if ('data' in newer) return newer;
	const { set, deleted } = newer.changes;
	if ('data' in older) {
		// Only the transaction map is ever written as changes.
		const data: IFormattedTransactions = {
			...(older.data as IFormattedTransactions),
			...set
		};
		for (const txid of deleted) delete data[txid];
		return { data };
	}
	const merged: TTransactionChanges = {
		set: { ...older.changes.set, ...set },
		deleted: older.changes.deleted.filter((txid) => !(txid in set))
	};
	for (const txid of deleted) {
		delete merged.set[txid];
		if (!merged.deleted.includes(txid)) merged.deleted.push(txid);
	}
	return { changes: merged };
};

export class Wallet {
	private _network: Network;
	private readonly _mnemonic?: string;
	private readonly _passphrase: string;
	private readonly _seed?: Buffer;
	private readonly _root?: BIP32Interface;
	// Account-level xpub node for watch-only wallets (no private keys).
	private readonly _accountNode?: BIP32Interface;
	// True key origin of the watch-only account xpub (master fingerprint +
	// path from that master), when the caller supplied it.
	private readonly _keyOrigin?: IKeyOrigin;
	// Sorted-multisig configuration: threshold + account-level PUBLIC nodes
	// for every cosigner (ours included when a mnemonic was provided), plus
	// each cosigner's true key origin when supplied.
	private readonly _multisig?: {
		threshold: number;
		cosigners: TCosigner[];
	};
	// Every node above the leaf of each path derived from _root (or from
	// _accountNode, for a watch-only wallet, which has no root), by path
	// prefix, for derivePathCached. switchNetwork swaps in the map of the
	// wallet it builds along with that wallet's root.
	private readonly _branches: Map<string, BIP32Interface> = new Map();
	private _data: IWalletData;
	private _getData: TGetData;
	private _setData?: TSetData;
	private _setTransactionChanges?: TSetTransactionChanges;
	private _customGetAddress?: (
		data: ICustomGetAddress
	) => Promise<Result<IGetAddressResponse>>; // For use with Bitkit.
	private _customGetScriptHash?: (
		data: ICustomGetScriptHash
	) => Promise<string>; // For use with Bitkit.
	private _pendingRefreshPromises: Array<(result: Result<void>) => void> = [];
	// The copy of the data refreshWallet answers with, keyed by the result of
	// the refresh it answers for. Made for the first caller that asks and
	// shared with the rest. A refresh whose callers only wait for it makes none.
	private readonly _refreshCopies = new WeakMap<
		Result<void>,
		Readonly<IWalletData>
	>();
	// Refresh bodies currently running. Forced refreshes bypass the isRefreshing
	// guard, so more than one can be in flight and the flag belongs to all of
	// them until the last one finishes.
	private _activeRefreshes = 0;
	// Set by a call queued behind a running refresh. That refresh may already
	// have read past whatever prompted the call (a deposit notification, the
	// block confirming it), so the last body to finish scans once more.
	private _refreshOwed = false;
	// onStart callbacks of refresh calls whose body has not started yet.
	private _refreshStartCallbacks: Array<() => void> = [];
	// Whether a refresh failed, or left a transaction unread or a window
	// address unsubscribed, since the last refresh body started. A new block
	// only runs a full refresh when something calls for one, and this is what
	// retries it.
	private _refreshFailed = false;
	// Outpoints our own broadcasts have spent, keyed 'txid:vout', each holding
	// the value _spendSeq had when the broadcast landed. The UTXO set is only
	// ever replaced wholesale by a scan, so a scan already in flight at that
	// moment answers from a server that has not seen the spend yet and would
	// put the coin back; the marks are what tell the two apart. Memory only:
	// a wallet that restarts scans against a server that knows the spend.
	// Both survive switchNetwork as a pair: a mark only means something
	// against the count it was taken from.
	private readonly _spentOutpoints: Map<string, number> = new Map();
	private _spendSeq = 0;
	// The mark every refreshUtxos query still in flight was issued at. A record
	// can only be dropped once the oldest of them has landed: drop it sooner
	// and the older scan's stale answer has nothing left to filter against.
	private readonly _scanMarks: number[] = [];
	// Every refreshUtxos query is numbered when issued, and the number of the
	// newest one whose answer was written is kept. Each answer replaces the
	// whole set, so without this an older query landing last would undo a
	// newer one.
	private _scanSeq = 0;
	private _appliedScanSeq = 0;
	// The coinbase outputs the last applied scan left out of the UTXO set and
	// balance because the next block cannot spend them. Later scans list their
	// addresses, which may have left the gap window by the time they mature.
	// Memory only.
	private _immatureUtxos: IUtxo[] = [];
	// Whether each young coin's transaction is a coinbase, by txid, so a coin
	// is looked up once rather than on every scan. Kept to the young coins of
	// the last lookup.
	private readonly _coinbaseTxids: Map<string, boolean> = new Map();
	// The coins that left the UTXO set, keyed 'txid:vout', with the address
	// each was at. A refresh reads the history of the addresses in the window
	// and of the coins still in the set, so the spend of a coin below the
	// window, by another device on the same seed or by a send of ours with no
	// change, is read only through this. An entry stays until a stored record
	// spends the coin, or its address's history no longer lists the
	// transaction that made it, or a scan finds the coin again. Memory only.
	private readonly _goneCoins: Map<string, IAddress> = new Map();
	// This wallet's tip at the first check a node without a txindex answered
	// "no such mempool transaction" for a record the rule of issue #871 kept,
	// by txid, or the highest tip it held if that was higher. A miss that
	// outlasts two new blocks is final (issue #935). Memory only: a restart
	// counts again from its own first miss, which only waits longer.
	private readonly _noTxindexMisses: Map<string, number> = new Map();
	// How often this session has set each transaction's exists flag to false,
	// by txid. A refresh acts on its answer for a transaction only if no
	// clearing came after its lookup went out: otherwise it neither rewrites
	// the record, which would read it as back, nor watches it again. Never
	// reset, so a count never repeats (issues #945 and #964).
	private readonly _ghostClearings: Map<string, number> = new Map();
	// Counts every clearing of a stored transaction record and every lost
	// block taken off one. A refresh reuses the history its address scan was
	// answered only while this holds still: an answer from before a repair
	// would undo it.
	private _recordRepairs = 0;
	// The highest tip updateHeader has replaced. A failover to a server
	// further behind lowers the tip, and that server may announce new blocks
	// while it catches up to the one a transaction was mined in (issue #935).
	private _replacedTipHeight = 0;
	// The previous output of every input of each PSBT buildPsbt returned, keyed
	// by the PSBT's unsigned transaction. importSignedPsbt finalizes nothing
	// else unless the caller hands it the unsigned PSBT, so an output rewritten
	// between build and sign is refused. Memory only.
	private readonly _builtPsbts: Map<string, bitcoin.TxOutput[]> = new Map();
	// The previous outputs _getInputData has looked up, keyed as InputData is,
	// least recently used first. A txid commits to its outputs, so an answer
	// never goes stale, confirmed or not. Memory only.
	private readonly _prevouts: Map<string, InputData[string]> = new Map();
	// Every stored address by script hash and by address, with the per-type
	// maps it was built from. A map replaced since then triggers a rebuild, so
	// writers must replace a map, never add to it in place. A built index is
	// never mutated, so one held across an await is a snapshot.
	private _addressLookup?: TAddressLookup;
	// Raised by disableMessagesOnCreate, lowered when the first refresh ends.
	// What the wallet reports before then is its stored history coming back,
	// not news, so onMessage hears none of it. A refused storage write is not
	// history, and the message is the only word a host gets of one, so it is
	// the one message that still passes (issue #1744). Separate from
	// disableMessages, which the host owns and stop() raises for good.
	private _quietUntilFirstRefresh: boolean;
	private _disableRefreshOnCreate: boolean;
	// Raised by stop(). Work that outlived the shutdown, above all the refresh
	// its deadline walked away from, must not undo the teardown.
	private _stopped = false;
	// Raised by stop() before it waits for the refresh in flight and the
	// queued writes. A wallet shutting down owes no further scan, and one
	// would only hold stop() up.
	private _stopping = false;
	// BIP32 account index as a path segment string ('0' by default).
	private readonly _account: string;
	// Requested at create time; merged with the stored value in setWalletData.
	private readonly _birthdayHeightOption?: number;
	// A failed storage read counts as a missing key instead of failing the load.
	private readonly _resetOnReadFailure: boolean;
	// Not readonly: switchNetwork rebuilds it, as it does transaction and
	// electrum.
	private _coinControl: CoinControl;

	public addressTypesToMonitor: EAddressType[];
	public coinSelectPreference: ECoinSelectPreference;
	public readonly isWatchOnly: boolean;
	// Set by IWallet.remainOffline: Electrum refuses every connect and request.
	public readonly remainOffline: boolean;
	public isRefreshing: boolean;
	public isSwitchingNetworks: boolean;
	public readonly id: string;
	public readonly name: string;
	public electrumOptions?: {
		net: Net;
		tls: Tls;
		servers?: TServer | TServer[];
		batchLimit?: number; // Maximum number of requests to be sent in a single batch
		batchDelay?: number; // Delay (in milliseconds) between each batch of requests
	};
	public electrum: Electrum;
	public addressType: EAddressType;
	public sendMessage: TOnMessage;
	public transaction: Transaction;
	public feeEstimates: IOnchainFees;
	public rbf: boolean;
	public selectedFeeId: EFeeId;
	public feeEstimationSource: TFeeEstimationSource;
	public readonly estimateFeesOnRegtest: boolean;
	public disableMessages: boolean;
	public gapLimitOptions: TGapLimitOptions;
	// Leveled diagnostic logger. Defaults to a console-backed logger at
	// 'info' (preserving historical console output); injectable via IWallet.
	public readonly logger: ILogger;
	private constructor({
		mnemonic,
		xpub,
		masterFingerprint,
		originPath,
		passphrase,
		seed,
		name,
		network = Network.bitcoin,
		addressType,
		account = 0,
		birthdayHeight,
		coinSelectPreference = ECoinSelectPreference.consolidate,
		storage,
		resetOnReadFailure = false,
		electrumOptions,
		remainOffline = false,
		onMessage = (): null => null,
		customGetAddress,
		customGetScriptHash,
		rbf = false,
		selectedFeeId = EFeeId.normal,
		feeEstimationSource = 'auto',
		estimateFeesOnRegtest = false,
		disableMessages = false,
		disableMessagesOnCreate = false,
		disableRefreshOnCreate = false,
		logger,
		addressTypesToMonitor = Object.values(EAddressType),
		gapLimitOptions = {
			lookBehind: GAP_LIMIT,
			lookAhead: GAP_LIMIT,
			lookBehindChange: GAP_LIMIT_CHANGE,
			lookAheadChange: GAP_LIMIT_CHANGE
		},
		multisig
	}: IWallet) {
		if (!mnemonic && !xpub && !multisig) {
			throw new Error('No mnemonic specified.');
		}
		if (name && name.includes('-'))
			throw new Error('Wallet name cannot include a hyphen (-).');
		if (!Number.isInteger(account) || account < 0) {
			throw new Error('account must be a non-negative integer.');
		}
		if (
			birthdayHeight !== undefined &&
			(!Number.isInteger(birthdayHeight) || birthdayHeight < 0)
		) {
			throw new Error('birthdayHeight must be a non-negative integer.');
		}
		this._account = String(account);
		this._birthdayHeightOption = birthdayHeight;
		this._network = network;
		this._passphrase = passphrase ?? '';
		this.isWatchOnly = !mnemonic;
		if (mnemonic) {
			if (!validateMnemonic(mnemonic)) throw new Error('Invalid mnemonic.');
			this._mnemonic = mnemonic;
			// A supplied seed is copied, so the wallet's own never changes with
			// the caller's buffer.
			this._seed = seed
				? Buffer.from(seed)
				: getSeed(this._mnemonic, this._passphrase);
			this._root = bip32.fromSeed(
				this._seed,
				this.getBitcoinNetwork(this._network)
			);
		}
		if (multisig) {
			if (addressType && addressType !== EAddressType.p2wsh) {
				throw new Error(
					'Multisig wallets only support the p2wsh address type.'
				);
			}
			const setup = this._initMultisig(multisig);
			this._multisig = setup.config;
			this.id = setup.id;
			this.addressType = EAddressType.p2wsh;
			// Multisig wallets derive exactly one script type.
			addressTypesToMonitor = [EAddressType.p2wsh];
		} else if (mnemonic) {
			if (addressType === EAddressType.p2wsh) {
				throw new Error(
					'p2wsh is a multisig address type. Use Wallet.createMultisig.'
				);
			}
			this.id = generateWalletId(this._seed!);
			this.addressType = addressType ?? EAddressType.p2wpkh;
		} else {
			const parseRes = parseExtendedPublicKey(xpub!, this._network);
			if (parseRes.isErr()) throw parseRes.error;
			const { node, addressType: inferredType } = parseRes.value;
			if (addressType && inferredType && addressType !== inferredType) {
				throw new Error(
					`The provided xpub prefix implies ${inferredType}, but addressType ${addressType} was requested.`
				);
			}
			const resolvedType = addressType ?? inferredType ?? EAddressType.p2wpkh;
			if (resolvedType === EAddressType.p2wsh) {
				throw new Error(
					'p2wsh is a multisig address type. Use Wallet.createMultisig with every cosigner xpub.'
				);
			}
			if (masterFingerprint) {
				const originRes = normalizeKeyOrigin(masterFingerprint, originPath);
				if (originRes.isErr()) throw originRes.error;
				this._keyOrigin = originRes.value;
			} else if (originPath) {
				throw new Error(
					'originPath requires masterFingerprint (a path is meaningless without the fingerprint it starts from).'
				);
			}
			this._accountNode = node;
			this.addressType = resolvedType;
			// Deterministic id across SLIP-132 encodings of the same account key.
			this.id = generateWalletId(
				Buffer.concat([node.publicKey, node.chainCode])
			);
			// A single account-level xpub only yields one address type.
			addressTypesToMonitor = [this.addressType];
		}
		if (!this._multisig) {
			// Sorted multisig cannot be derived without cosigner keys; it never
			// belongs in a single-sig wallet's monitor set.
			addressTypesToMonitor = addressTypesToMonitor.filter(
				(type) => type !== EAddressType.p2wsh
			);
		}
		this.logger = logger ?? createConsoleLogger('info');
		this._data = getDefaultWalletData();
		registerLiveWallet(this, {
			data: () => this._data,
			refresh: (options) => this._refresh(options)
		});
		this._getData = storage?.getData ?? getDataFallback;
		this._setData = storage?.setData;
		this._setTransactionChanges = storage?.setTransactionChanges;
		this._resetOnReadFailure = resetOnReadFailure;
		this._quietUntilFirstRefresh = disableMessagesOnCreate;
		this._disableRefreshOnCreate = disableRefreshOnCreate;
		if (customGetAddress) this._customGetAddress = customGetAddress;
		if (customGetScriptHash) this._customGetScriptHash = customGetScriptHash;
		this.name = name ?? this.id;
		this.coinSelectPreference = coinSelectPreference;
		this.transaction = new Transaction({
			wallet: this
		});
		this._coinControl = new CoinControl({ wallet: this });
		this.feeEstimates = cloneDeep(defaultFeesShape);
		this.disableMessages = disableMessages;
		this.sendMessage = <K extends keyof TMessageDataMap>(
			key: K,
			data: TMessageDataMap[K]
		): void => {
			if (this.disableMessages) return;
			if (this._quietUntilFirstRefresh && key !== 'storageWriteFailed') return;
			onMessage(key, data);
		};
		this.electrumOptions = electrumOptions;
		this.remainOffline = remainOffline;
		this.electrum = new Electrum({
			wallet: this,
			network: this.network,
			...electrumOptions,
			// Started by Wallet.create once storage has loaded. A poll that
			// connects first lets a block notification refresh the default state
			// and save its address indexes over the stored ones.
			pollConnection: false
		});
		this.rbf = rbf;
		this.selectedFeeId = selectedFeeId;
		this.feeEstimationSource = feeEstimationSource;
		this.estimateFeesOnRegtest = estimateFeesOnRegtest;
		this.isRefreshing = false;
		this.isSwitchingNetworks = false;
		this.addressTypesToMonitor = addressTypesToMonitor;
		if (!this.addressTypesToMonitor.includes(this.addressType)) {
			this.addressTypesToMonitor.push(this.addressType);
		}
		// Remove duplicates
		this.addressTypesToMonitor = [...new Set(this.addressTypesToMonitor)];
		this.gapLimitOptions = {
			lookBehind: isPositive(gapLimitOptions.lookBehind)
				? gapLimitOptions.lookBehind
				: 1,
			lookAhead: isPositive(gapLimitOptions.lookAhead)
				? gapLimitOptions.lookAhead
				: 1,
			lookBehindChange: isPositive(gapLimitOptions.lookBehindChange)
				? gapLimitOptions.lookBehindChange
				: 1,
			lookAheadChange: isPositive(gapLimitOptions.lookAheadChange)
				? gapLimitOptions.lookAheadChange
				: 1
		};
	}

	/**
	 * A frozen copy of the wallet's data as it is now. It does not follow
	 * later changes, and writing to it throws: change data with updateData.
	 * Each read copies the whole history, so code that reads one field often
	 * should use the getter for that field (balance, utxos, transactions).
	 */
	public get data(): Readonly<IWalletData> {
		return deepFreeze(cloneDeep(this._data));
	}

	/**
	 * Replaces the given fields of the wallet's data and saves each one. The
	 * fields change at once, and each save queues behind the writes already
	 * made to its field, as the wallet's own saves do. The values are copied,
	 * so changing them afterwards does not reach the wallet. Nothing derived
	 * from a field is recalculated: new utxos leave balance as it was.
	 *
	 * A patch with blacklistedUtxos first waits for any freeze or unfreeze in
	 * flight, as those wait for each other. A patch with addressIndex counts
	 * as a move of the receive index, so getAddress saves it again before
	 * handing it out if storage refused it here.
	 * @param {Partial<IWalletData>} patch
	 * @returns {Promise<Result<string>>} Err when storage refused a field.
	 * Each refusal also reaches onMessage as storageWriteFailed.
	 */
	public async updateData(
		patch: Partial<IWalletData>
	): Promise<Result<string>> {
		const keys = objectKeys(patch).filter((key) => patch[key] !== undefined);
		const unknown = keys.filter(
			(key) => !Object.prototype.hasOwnProperty.call(defaultWalletData, key)
		);
		if (unknown.length) {
			return err(`Unknown wallet data fields: ${unknown.join(', ')}.`);
		}
		const update = async (): Promise<Result<string>> => {
			const { addressIndex } = patch;
			if (
				addressIndex &&
				Object.values(EAddressType).some(
					(type) =>
						addressIndex[type]?.index !== this._data.addressIndex[type]?.index
				)
			) {
				this.receiveIndexMoves++;
			}
			const data = this._data as Record<TWalletDataKeys, unknown>;
			for (const key of keys) data[key] = cloneDeep(patch[key]);
			const saved = await Promise.all(
				keys.map((key) =>
					key === 'addressIndex'
						? this.saveReceiveIndex()
						: this.saveWalletData(key, this._data[key])
				)
			);
			const refused = saved.flatMap((res) =>
				res.isErr() ? [res.error.message] : []
			);
			if (refused.length) return err(refused.join(' '));
			return ok('Wallet data updated.');
		};
		return keys.includes('blacklistedUtxos')
			? this._coinControl.runBlacklistWrite(update)
			: update();
	}

	public get transactions(): IFormattedTransactions {
		return this._data.transactions;
	}

	public get unconfirmedTransactions(): IFormattedTransactions {
		return this._data.unconfirmedTransactions;
	}

	public get utxos(): IUtxo[] {
		return this._data.utxos;
	}

	public get balance(): number {
		return this._data.balance;
	}

	/** Whether a refresh failed, or left a transaction unread or a window
	 *  address unsubscribed, since the last refresh began. While it is set
	 *  the next block refreshes in full, and the connection poll asks for
	 *  another refresh, less and less often. */
	public get refreshFailed(): boolean {
		return this._refreshFailed;
	}

	/** Whether a coinbase output the last scan held back as immature can be
	 *  spent in the next block. The next block refreshes in full while it is
	 *  set, which puts the coin in the UTXO set. */
	public get coinbaseMatured(): boolean {
		const tip = this._data.header?.height ?? 0;
		return this._immatureUtxos.some((utxo) =>
			coinbaseSpendable(utxo.height, tip)
		);
	}

	public get network(): Network {
		return this._network;
	}

	/** BIP32 account index this wallet derives from (default 0). */
	public get account(): number {
		return Number(this._account);
	}

	/**
	 * Wallet creation height (0 = unknown). HONEST SCOPE: the Electrum
	 * protocol addresses history by scripthash, not by height, so a birthday
	 * cannot reduce Electrum scan work today. The value is persisted
	 * (earliest provided value wins), included in exportDescriptors() output,
	 * and recorded for future backends (bitcoind RPC / compact filters) and
	 * external tooling that CAN bound scans by height.
	 */
	public get birthdayHeight(): number {
		return this._data.birthdayHeight ?? 0;
	}

	/** True when this wallet is a sorted-multisig (p2wsh) wallet. */
	public get isMultisig(): boolean {
		return !!this._multisig;
	}

	/** Threshold and cosigner count for multisig wallets. */
	public get multisigInfo():
		| { threshold: number; totalCosigners: number }
		| undefined {
		if (!this._multisig) return undefined;
		return {
			threshold: this._multisig.threshold,
			totalCosigners: this._multisig.cosigners.length
		};
	}

	static async create(params: IWallet): Promise<Result<Wallet>> {
		// Outside the try, so the catch can reach a wallet the constructor built.
		let wallet: Wallet | undefined;
		try {
			wallet = new Wallet(params);
			const res = await wallet.setWalletData();
			if (res.isErr()) {
				await wallet._abandonFailedCreate();
				return err(res.error);
			}
			wallet.electrum.startConnectionPolling();
			void wallet.updateFeeEstimates(true);
			// A host that owns the startup refresh (and must hold its ONE
			// promise, e.g. BeignetNode.waitForInitialSync) opts out here so
			// the wallet never scans twice at boot (issue #548).
			if (!wallet._disableRefreshOnCreate) void wallet._refresh({});
			return ok(wallet);
		} catch (e) {
			if (wallet) await wallet._abandonFailedCreate();
			return err(e);
		}
	}

	/**
	 * Silences and stops a wallet Wallet.create is about to report as failed
	 * (issue #966). The caller never receives this instance, so nothing else
	 * could ever stop a connection poll or connect it had started: it would go
	 * on connecting, calling onMessage for a wallet the caller was told does
	 * not exist, and keeping the process alive.
	 *
	 * Never throws. A teardown that fails is logged, so the caller still gets
	 * the error that failed the create rather than this one.
	 * @private
	 * @returns {Promise<void>}
	 */
	private async _abandonFailedCreate(): Promise<void> {
		this.disableMessages = true;
		try {
			await this.electrum.abandon();
		} catch (e) {
			this.logger.warn(
				'Unable to stop the Electrum connection of a wallet that failed to create.',
				e
			);
		}
	}

	/**
	 * Creates a watch-only wallet from an account-level extended public key
	 * (xpub/ypub/zpub/tpub/upub/vpub). The key is assumed to sit at the
	 * account level (m/purpose'/coin'/account', e.g. m/84'/0'/0' for p2wpkh),
	 * so receive and change addresses are derived publicly as xpub/0/i and
	 * xpub/1/i. All read-only functionality works; anything that requires
	 * private keys fails with WatchOnlySigningError.
	 * The account option does not affect derivation here (the xpub already
	 * encodes its account); it only namespaces the storage keys so two
	 * watch-only wallets over different account xpubs can share storage.
	 * @param {IWatchOnlyWallet} params
	 * @returns {Promise<Result<Wallet>>}
	 */
	static async createWatchOnly(
		params: IWatchOnlyWallet
	): Promise<Result<Wallet>> {
		if (!params?.xpub) return err('No xpub provided.');
		return await Wallet.create(params);
	}

	/**
	 * Creates a sorted-multisig (BIP 48 / BIP 67) P2WSH wallet:
	 * wsh(sortedmulti(threshold, cosigner keys...)), derived at
	 * m/48'/coin'/account'/2'/{0,1}/index. Cosigners are provided as
	 * account-level extended public keys (xpub/tpub or SLIP-132 Zpub/Vpub).
	 * When a mnemonic is provided we are one of the cosigners: our BIP 48
	 * account xpub is derived and included automatically. Without a mnemonic
	 * the wallet is a watch-only multisig (full read-only surface, no
	 * signing). Spending is PSBT-only: buildPsbt -> signPsbtWithOurKey ->
	 * combinePsbts -> importSignedPsbt -> broadcastTransaction.
	 * @param {IMultisigWallet} params
	 * @returns {Promise<Result<Wallet>>}
	 */
	static async createMultisig(
		params: IMultisigWallet
	): Promise<Result<Wallet>> {
		if (!params) return err('No multisig parameters provided.');
		const { threshold, cosigners, ourXpub, ...walletParams } = params;
		return await Wallet.create({
			...walletParams,
			addressType: EAddressType.p2wsh,
			multisig: { threshold, cosigners, ourXpub }
		});
	}

	/**
	 * Validates the multisig options and resolves every cosigner to an
	 * account-level PUBLIC node. Requires _network/_account/_root to be set.
	 * The cosigner list is stored sorted by account public key so every
	 * instance of the same quorum is deterministic (BIP 67 ordering of the
	 * DERIVED child keys happens per address in
	 * buildSortedMultisigPaymentFromKeys).
	 * @private
	 * @param {IMultisigOptions} multisig
	 * @returns {{ config; id }}
	 */
	private _initMultisig(multisig: IMultisigOptions): {
		config: {
			threshold: number;
			cosigners: TCosigner[];
		};
		id: string;
	} {
		const { threshold, cosigners, ourXpub } = multisig;
		if (!Number.isInteger(threshold) || threshold < 1) {
			throw new Error('Multisig threshold must be a positive integer.');
		}
		const keyId = (node: BIP32Interface): string =>
			Buffer.concat([node.publicKey, node.chainCode]).toString('hex');
		const entries: TCosigner[] = [];
		const addCosigner = (cosigner: string | IMultisigCosigner): void => {
			const info: IMultisigCosigner =
				typeof cosigner === 'string' ? { xpub: cosigner } : cosigner;
			const { xpub, masterFingerprint, originPath } = info;
			const res = parseExtendedPublicKey(xpub, this._network);
			if (res.isErr()) throw res.error;
			const node = res.value.node;
			if (entries.some((e) => keyId(e.node) === keyId(node))) {
				throw new Error(`Duplicate cosigner xpub provided: ${xpub}`);
			}
			let keyOrigin: IKeyOrigin | undefined;
			if (masterFingerprint) {
				const originRes = normalizeKeyOrigin(masterFingerprint, originPath);
				if (originRes.isErr()) throw originRes.error;
				keyOrigin = originRes.value;
			} else if (originPath) {
				throw new Error(
					`Cosigner ${xpub} has an originPath but no masterFingerprint.`
				);
			}
			entries.push({ node, isOurs: false, keyOrigin, branches: new Map() });
		};
		for (const cosigner of cosigners ?? []) addCosigner(cosigner);
		if (this._root) {
			// We are a cosigner: derive our BIP 48 account xpub and include it.
			const coinType = this._network === Network.bitcoin ? '0' : '1';
			const ourNode = this._root
				.derivePath(`m/48'/${coinType}'/${this._account}'/2'`)
				.neutered();
			if (ourXpub) {
				const parsed = parseExtendedPublicKey(ourXpub, this._network);
				if (parsed.isErr()) throw parsed.error;
				if (keyId(parsed.value.node) !== keyId(ourNode)) {
					throw new Error(
						`ourXpub does not match the account xpub derived from the mnemonic at m/48'/${coinType}'/${this._account}'/2'.`
					);
				}
			}
			const existing = entries.find((e) => keyId(e.node) === keyId(ourNode));
			if (existing) {
				existing.isOurs = true;
			} else {
				entries.push({ node: ourNode, isOurs: true, branches: new Map() });
			}
		} else if (ourXpub) {
			// Watch-only multisig: ourXpub is just another cosigner key.
			addCosigner(ourXpub);
		}
		const n = entries.length;
		if (threshold > n) {
			throw new Error(
				`Multisig threshold (${threshold}) exceeds the number of cosigners (${n}).`
			);
		}
		if (n > 15) {
			throw new Error(`Multisig supports at most 15 cosigners, received ${n}.`);
		}
		entries.sort((a, b) => a.node.publicKey.compare(b.node.publicKey));
		// Deterministic id for the quorum, independent of input order and of
		// which cosigner (or watch-only coordinator) instantiates it.
		const id = generateWalletId(
			Buffer.concat([
				Buffer.from('sortedmulti'),
				Buffer.from([threshold, n]),
				...entries.map((e) =>
					Buffer.concat([e.node.publicKey, e.node.chainCode])
				)
			])
		);
		return { config: { threshold, cosigners: entries }, id };
	}

	/**
	 * Builds the sorted-multisig payment data for a full BIP 48 path
	 * (m/48'/coin'/account'/2'/change/index): the P2WSH address/output, the
	 * m-of-n witnessScript and one bip32Derivation entry per cosigner
	 * (ordered by BIP 67 derived-key order). publicKey is OUR derived child
	 * key when a mnemonic is present, '' for watch-only multisig.
	 * @param {string} path
	 * @returns {Result}
	 */
	public getMultisigPayment(path: string): Result<{
		address: string;
		output: Buffer;
		witnessScript: Buffer;
		publicKey: string;
		derivations: { masterFingerprint: Buffer; path: string; pubkey: Buffer }[];
	}> {
		try {
			if (!this._multisig) {
				return err('This wallet is not a multisig wallet.');
			}
			const parsed = parseBip48Path(path);
			if (parsed.isErr()) return err(parsed.error);
			const { coinType, account, change, index } = parsed.value;
			const expectedCoin = this._network === Network.bitcoin ? '0' : '1';
			if (coinType !== expectedCoin || account !== this._account) {
				return err(
					`Path ${path} does not match this wallet (expected m/48'/${expectedCoin}'/${this._account}'/2'/change/index).`
				);
			}
			const childKeys = this._multisig.cosigners.map(
				(c) =>
					derivePathCached(c.node, `${change}/${index}`, c.branches).publicKey
			);
			const payment = buildSortedMultisigPaymentFromKeys({
				threshold: this._multisig.threshold,
				publicKeys: childKeys,
				network: this.getBitcoinNetwork()
			});
			if (payment.isErr()) return err(payment.error);
			const perCosigner = this._multisig.cosigners
				.map((c, i) => {
					let masterFingerprint: Buffer;
					let cosignerPath = path;
					if (c.isOurs && this._root) {
						masterFingerprint = Buffer.from(this._root.fingerprint);
					} else if (c.keyOrigin) {
						// The cosigner's true origin was supplied: pair its master
						// fingerprint with the path THAT device derives, so hardware
						// cosigners recognize the entry (BIP 174).
						masterFingerprint = Buffer.from(c.keyOrigin.fingerprint);
						if (c.keyOrigin.path) {
							cosignerPath = `m/${c.keyOrigin.path}/${change}/${index}`;
						}
					} else {
						// Only the account xpub is known for this cosigner; expose
						// its parent fingerprint (watch-only single-sig convention).
						masterFingerprint = Buffer.alloc(4);
						masterFingerprint.writeUInt32BE(c.node.parentFingerprint ?? 0, 0);
					}
					return {
						masterFingerprint,
						path: cosignerPath,
						pubkey: childKeys[i],
						isOurs: c.isOurs
					};
				})
				.sort((a, b) => a.pubkey.compare(b.pubkey));
			const ours = perCosigner.find((d) => d.isOurs);
			return ok({
				address: payment.value.address,
				output: payment.value.output,
				witnessScript: payment.value.witnessScript,
				publicKey: ours && this._root ? ours.pubkey.toString('hex') : '',
				derivations: perCosigner.map((d) => ({
					masterFingerprint: d.masterFingerprint,
					path: d.path,
					pubkey: d.pubkey
				}))
			});
		} catch (e) {
			return err(e);
		}
	}

	/**
	 * Stops the wallet permanently, waiting up to refreshTimeout for active
	 * refreshes and for the storage writes already queued at the call.
	 * @param {Object} [options]
	 * @param {number} [options.refreshTimeout] How long to wait for an in-flight refresh and queued writes, in ms.
	 * @returns {Promise<Result<string>>}
	 */
	public async stop({
		refreshTimeout = STOP_REFRESH_WAIT_MS
	}: { refreshTimeout?: number } = {}): Promise<Result<string>> {
		let abandonedRefresh = false;
		let abandonedWrites: string[] = [];
		// One deadline for both waits below: the writes get what the refresh
		// left of it, never a second deadline of their own.
		const deadline = Date.now() + refreshTimeout;
		// Writes callers issued before the shutdown. Clearing _setData drops a
		// write still waiting its turn, so they get their chance first.
		const queuedWrites = Object.entries(this.savingOperations);
		this._stopping = true;
		try {
			try {
				// if we are refreshing, we need to wait for it to finish
				if (this.isRefreshing) {
					abandonedRefresh = !(await this._waitForRefresh(refreshTimeout));
				}
				// Only with a write queued: with nothing to wait for, the teardown
				// below runs in the same tick as the call, as it always has.
				if (queuedWrites.length) {
					abandonedWrites = await this._waitForWrites(
						queuedWrites,
						deadline - Date.now()
					);
				}
			} finally {
				// However the wait above ended, the teardown runs: a shutdown that
				// leaves the socket and the message callback live is worse than one
				// that abandons a read. The flag is what makes the rest of it
				// stick: an abandoned refresh resumes after this point, and would
				// otherwise reconnect and re-enable messages on its way out.
				this._stopped = true;
				// disable onMessage callback
				this.disableMessages = true;
				// disable saving to storage
				this._setData = undefined;
				this._setTransactionChanges = undefined;
				// Nothing checks again here, and a new wallet counts afresh.
				this._noTxindexMisses.clear();
				// disconnect from Electrum
				await this.electrum.disconnect();
			}
			const abandoned: string[] = [];
			if (abandonedRefresh) abandoned.push('a refresh');
			if (abandonedWrites.length) {
				abandoned.push(`writes to ${abandonedWrites.join(', ')}`);
			}
			if (abandoned.length) {
				const message = `Wallet stopped, abandoning ${abandoned.join(
					' and '
				)} that did not finish within ${refreshTimeout}ms.`;
				this.logger.warn(message);
				return ok(message);
			}
			return ok('Wallet stopped.');
		} catch (e) {
			return err(e);
		}
	}

	/**
	 * Waits for the given queued writes, for at most `timeout` ms. Resolves
	 * the keys whose writes were still pending when the deadline came.
	 *
	 * Never rejects (saveWalletData's queue does not), and never cancels: a
	 * write the adapter is already making may still land after stop(), while
	 * those queued behind it are dropped by the cleared _setData.
	 * @private
	 */
	private async _waitForWrites(
		writes: [string, Promise<Result<string>>][],
		timeout: number
	): Promise<string[]> {
		if (!writes.length) return [];
		const pending = new Set(writes.map(([key]) => key));
		let timer: ReturnType<typeof setTimeout> | undefined;
		const deadline = new Promise<void>((resolve) => {
			timer = setTimeout(resolve, Math.max(0, timeout));
		});
		try {
			await Promise.race([
				Promise.all(
					writes.map(([key, write]) =>
						write.then(() => {
							pending.delete(key);
						})
					)
				),
				deadline
			]);
		} finally {
			clearTimeout(timer);
		}
		return [...pending];
	}

	/**
	 * Waits for the refresh in flight, for at most `timeout` ms. Resolves true
	 * when the refresh settled first, false when the deadline did.
	 *
	 * Never rejects, and never cancels: the refresh keeps running, its writes
	 * dropped by the cleared _setData, and the resolver queued here stays on
	 * _pendingRefreshPromises to be collected with the wallet. See
	 * STOP_REFRESH_WAIT_MS for why the wait has to be bounded at all.
	 * @private
	 */
	private async _waitForRefresh(timeout: number): Promise<boolean> {
		let timer: ReturnType<typeof setTimeout> | undefined;
		const deadline = new Promise<boolean>((resolve) => {
			timer = setTimeout(() => resolve(false), timeout);
		});
		try {
			return await Promise.race([
				this._refresh({}).then(
					() => true,
					// A refresh that threw is a refresh that is over.
					() => true
				),
				deadline
			]);
		} finally {
			clearTimeout(timer);
		}
	}

	public updateCoinSelectPreference(
		coinSelectPreference: ECoinSelectPreference
	): void {
		this.coinSelectPreference = coinSelectPreference;
	}

	/**
	 * Switches the wallet to another network, replacing its data, Transaction
	 * and Electrum with that network's.
	 *
	 * Runs under the send lock. A send, boost, sweep or PSBT build in flight
	 * stages on the Transaction and broadcasts on the Electrum this replaces,
	 * so it finishes on the network it started on first, and one that arrives
	 * meanwhile runs on the new network once the switch is done (#1636). Like
	 * the wallet's own send methods, a switch called from inside a withSendLock
	 * session waits on the lock that session holds and never settles.
	 * @param {Network} network
	 * @param {TServer | TServer[]} [servers]
	 * @returns {Promise<Result<Wallet>>}
	 */
	public async switchNetwork(
		network: Network,
		servers?: TServer | TServer[]
	): Promise<Result<Wallet>> {
		if (this._multisig) {
			// Cosigner xpub version bytes encode the network; a new multisig
			// wallet must be created from keys for the target network.
			return err(
				'Multisig wallets cannot switch networks. Create a new multisig wallet with cosigner xpubs for the target network.'
			);
		}
		if (this.isWatchOnly) {
			// The xpub version bytes encode the network; a new watch-only wallet
			// must be created from a key that matches the target network.
			return err(
				'Watch-only wallets cannot switch networks. Create a new watch-only wallet with an xpub for the target network.'
			);
		}
		return this.runSend(() => this.switchNetworkLocked(network, servers));
	}

	private async switchNetworkLocked(
		network: Network,
		servers?: TServer | TServer[]
	): Promise<Result<Wallet>> {
		this.isSwitchingNetworks = true;
		const params: IWallet = {
			...this,
			mnemonic: this._mnemonic,
			passphrase: this._passphrase,
			account: Number(this._account),
			birthdayHeight: this._birthdayHeightOption,
			network,
			// The servers were for the network being left; everything else about
			// the Electrum connection still applies.
			electrumOptions: {
				...this.electrumOptions,
				servers
			},
			storage: {
				getData: this._getData,
				setData: this._setData,
				setTransactionChanges: this._setTransactionChanges
			},
			resetOnReadFailure: this._resetOnReadFailure,
			// The constructor reads the public option names, not the private
			// fields the spread above carries, and the result is copied back onto
			// this wallet below.
			disableMessagesOnCreate: this._quietUntilFirstRefresh,
			disableRefreshOnCreate: this._disableRefreshOnCreate,
			onMessage: this.sendMessage
		};
		try {
			// Only its state is kept. Wallet.create would also start a refresh and
			// a fee update on it, connecting an instance nobody holds.
			const next = new Wallet(params);
			await next.electrum.abandon();
			// An addressIndex write that lands from here on may be missing from
			// the read below, and is adopted once that read is installed.
			this.landedReceiveIndex = {};
			const res = await next.setWalletData();
			if (res.isErr()) return err(res.error);
			await this.electrum.disconnect();
			// Its arrow methods and sendMessage close over it, so this wallet
			// keeps its own. So does the refresh bookkeeping: a refresh still
			// running here settles against it, and the one started below queues
			// behind that refresh. So does the write queue: a write still waiting
			// for storage has to stay ahead of later writes to its key, including
			// ones made after switching back to its network. So does the receive
			// index move count: an issuance still out settles against it, and
			// against a fresh one it would mark later unsaved moves as saved. So
			// do the landed index writes, for the adoption below. So does the
			// send lock: this switch holds it, and the sends queued behind it are
			// chained on it, so a fresh one would let a send that arrives later
			// run alongside them. So does what this session remembers across
			// sends and refreshes: the PSBTs it built, each transaction's
			// clearing count, which must never repeat, the txindex misses it is
			// counting, and the outpoints its broadcasts spent, together with the
			// count their marks are measured against (#1636).
			const kept = new Set([
				'isSwitchingNetworks',
				'isRefreshing',
				'_activeRefreshes',
				'_refreshOwed',
				'_pendingRefreshPromises',
				'_refreshStartCallbacks',
				'savingOperations',
				'waitingWrites',
				'receiveIndexMoves',
				'landedReceiveIndex',
				'sendLock',
				'_builtPsbts',
				'_ghostClearings',
				'_noTxindexMisses',
				'_spentOutpoints',
				'_spendSeq'
			]);
			Object.assign(
				this,
				Object.fromEntries(
					Object.entries(next).filter(
						([key, value]) => typeof value !== 'function' && !kept.has(key)
					)
				)
			);
			// The receive index was just read from storage, so it has nothing to
			// save. Writing it again could land behind an issuance still out and
			// put storage back on an older index. A write that landed while the
			// read was out is already in storage, and only needs adopting here.
			this.receiveIndexMovesSaved = this.receiveIndexMoves;
			this.adoptLandedReceiveIndex();
			// Each points back at the wallet that constructed it. Nothing is
			// staged on the Transaction replaced here: the send lock this switch
			// holds is what every staging call runs under.
			this.transaction = new Transaction({ wallet: this });
			this._coinControl = new CoinControl({ wallet: this });
			this.electrum = new Electrum({
				wallet: this,
				network,
				...params.electrumOptions
			});
			void this._refresh({});
			await this.updateFeeEstimates(true);
			return ok(this);
		} catch (e) {
			return err(e);
		} finally {
			this.isSwitchingNetworks = false;
		}
	}

	/**
	 * Updates the address type for the current wallet.
	 * @param {EAddressType} addressType
	 * @returns {Promise<void>}
	 */
	async updateAddressType(addressType: EAddressType): Promise<void> {
		if (addressType === EAddressType.p2wsh && !this._multisig) {
			throw new Error(
				'p2wsh is a multisig address type. Use Wallet.createMultisig.'
			);
		}
		if (this._multisig && addressType !== EAddressType.p2wsh) {
			throw new Error('Multisig wallets only support the p2wsh address type.');
		}
		this.addressType = addressType;
		if (!this.addressTypesToMonitor.includes(this.addressType)) {
			this.addressTypesToMonitor.push(this.addressType);
		}
		await this.saveWalletData('addressType', addressType);
		await this._refresh({});
	}

	/**
	 * Refreshes/Syncs the wallet data.
	 * @param {boolean} [scanAllAddresses]
	 * @param {string[]} [additionalAddresses]
	 * @param {boolean} [force] Runs even while another refresh is in flight.
	 * @param {() => void} [onStart] Called when a refresh body that starts after
	 * this call begins: at once when nothing is refreshing, later when the call
	 * queues behind a refresh in flight, never when the wallet stops first.
	 * @returns {Promise<Result<IWalletData>>} A frozen copy of the data once
	 * the refresh ends.
	 */
	public async refreshWallet({
		scanAllAddresses,
		additionalAddresses,
		force,
		onStart
	}: {
		scanAllAddresses?: boolean;
		additionalAddresses?: string[];
		force?: boolean;
		onStart?: () => void;
	} = {}): Promise<Result<IWalletData>> {
		return this._snapshotOf(
			await this._refresh({
				scanAllAddresses,
				additionalAddresses,
				force,
				onStart
			})
		);
	}

	/**
	 * refreshWallet without the copy of the data, for the callers that only
	 * wait for the refresh: the wallet itself, Electrum and the daemon. The
	 * copy walks the whole history.
	 * @private
	 */
	private async _refresh({
		scanAllAddresses = false,
		additionalAddresses = [],
		force = false,
		onStart
	}: TRefreshOptions): Promise<Result<void>> {
		// A stopping wallet starts no new body: one started while stop() waits
		// on queued writes would only be abandoned mid-step by the teardown. A
		// call made while a refresh is in flight still queues behind it, which
		// is how stop() waits for one.
		if (this._stopped || (this._stopping && !this.isRefreshing))
			return err('Wallet stopped.');
		if (onStart) this._refreshStartCallbacks.push(onStart);
		if (this.isRefreshing && !force) {
			this._refreshOwed = true;
			return new Promise((resolve) => {
				this._pendingRefreshPromises.push(resolve);
			});
		}
		// The flag stays up until the LAST refresh body finishes, not the first.
		// A forced refresh bypasses the guard above, so it can run nested inside
		// one already in flight (_refresh -> updateTransactions ->
		// checkUnconfirmedTransactions -> updateGhostTransactions ->
		// _rescanAddresses -> _refresh) or alongside one as a sibling, and
		// lowering the flag while either is still working hands a third caller a
		// concurrent refresh and lets stop() disconnect underneath it. Never
		// lowering it for forced refreshes was the other half of the bug: a
		// standalone rescanAddresses left isRefreshing set for the life of the
		// wallet, so every later refresh queued a promise nothing would resolve
		// and stop() waited on one forever.
		this._activeRefreshes += 1;
		this.isRefreshing = true;
		void this.updateFeeEstimates();
		let result: Result<void>;
		let scan = { scanAllAddresses, additionalAddresses };
		try {
			for (;;) {
				for (const started of this._refreshStartCallbacks.splice(0)) {
					try {
						started();
					} catch {
						// A caller's hook must not cost the refresh.
					}
				}
				this._refreshFailed = false;
				try {
					result = await this._runRefresh(scan);
				} catch (e) {
					result = err(e);
				}
				if (result.isErr()) this._refreshFailed = true;
				// A call queued while this body ran is answered with a scan that
				// starts after it, however many were queued. Only the last body in
				// flight answers the queue, so a nested or sibling forced refresh
				// finishing first leaves the re-run to the one still running.
				if (!this._refreshOwed || this._activeRefreshes > 1 || this._stopping)
					break;
				this._refreshOwed = false;
				scan = { scanAllAddresses: false, additionalAddresses: [] };
			}
		} finally {
			this._activeRefreshes -= 1;
			// Harmless after stop(): disableMessages, which the teardown raised,
			// still silences everything.
			this._quietUntilFirstRefresh = false;
		}
		if (this._activeRefreshes === 0) {
			this._resolveAllPendingRefreshPromises(result);
		}
		return result;
	}

	/**
	 * The refresh itself. The isRefreshing flag is owned by _refresh.
	 * @param {boolean} scanAllAddresses
	 * @param {string[]} additionalAddresses
	 * @returns {Promise<Result<void>>}
	 */
	private async _runRefresh({
		scanAllAddresses,
		additionalAddresses
	}: {
		scanAllAddresses: boolean;
		additionalAddresses: string[];
	}): Promise<Result<void>> {
		// stop() abandons the refresh it timed out on rather than cancelling it,
		// so every step boundary below is a point that refresh can wake up on the
		// far side of the teardown. Each remaining step reaches Electrum, and
		// those calls dial whenever connectedToElectrum is false, which clears
		// Electrum's own _disconnected flag and leaves a socket running behind a
		// wallet that has shut down.
		const stopped = 'Wallet stopped.';
		const r0 = await this.setZeroIndexAddresses();
		if (r0.isErr()) {
			return err(r0.error);
		}
		if (this._stopped) return err(stopped);
		const electrum = this.electrum;
		const repairs = this._recordRepairs;
		const scan: TAddressScan = {
			history: new Map(),
			current: () =>
				this.electrum === electrum && this._recordRepairs === repairs,
			utxoAddresses: {}
		};
		const r1 = await this.updateAddressIndexes(scan);
		if (r1.isErr()) {
			return err(r1.error);
		}
		if (this._stopped) return err(stopped);
		const r2 = await this.refreshUtxos({
			scanningStrategy: scanAllAddresses ? EScanningStrategy.all : undefined,
			additionalAddresses,
			additionalScriptHashes: scan.utxoAddresses
		});
		if (r2.isErr()) {
			return err(r2.error);
		}
		if (this._stopped) return err(stopped);
		const r3 = await this.updateTransactions({ scanAllAddresses, scan });
		if (r3.isErr()) {
			return err(r3.error);
		}
		if (this._stopped) return err(stopped);
		await this.subscribeWindows();
		return ok(undefined);
	}

	/**
	 * Subscribes the receive and change gap windows. An address left
	 * unsubscribed is only read again by a full refresh, so a failure owes the
	 * next block one.
	 * @private
	 * @returns {Promise<void>}
	 */
	private async subscribeWindows(): Promise<void> {
		const subscribed = await this.electrum.subscribeToAddresses();
		if (subscribed.isErr()) this._refreshFailed = true;
	}

	/**
	 * What refreshWallet and rescanAddresses answer a settled refresh with.
	 * @private
	 */
	private _snapshotOf(refreshed: Result<void>): Result<IWalletData> {
		if (refreshed.isErr()) return err(refreshed.error);
		let copy = this._refreshCopies.get(refreshed);
		if (!copy) {
			copy = this.data;
			this._refreshCopies.set(refreshed, copy);
		}
		return ok(copy);
	}

	/** Releases the refresh flag and hands `result` to every queued caller. */
	private _resolveAllPendingRefreshPromises(result: Result<void>): void {
		this.isRefreshing = false;
		this._refreshOwed = false;
		while (this._pendingRefreshPromises.length > 0) {
			const resolve = this._pendingRefreshPromises.shift();
			if (resolve) {
				resolve(result);
			}
		}
	}

	/**
	 * Sets the wallet data object.
	 * @returns {Promise<Result<boolean>>}
	 * @private
	 */
	private async setWalletData(): Promise<Result<boolean>> {
		try {
			const storageIdCheckRes = await this.storageIdCheck(this.id);
			if (storageIdCheckRes.isErr()) return err(storageIdCheckRes.error);
			this._data = getDefaultWalletData();
			const walletDataResponse = await this.getWalletData();
			if (walletDataResponse.isErr()) return err(walletDataResponse.error);
			this._data = walletDataResponse.value;
			await this._scrubStoredSendTransaction();
			await this._upgradeStoredTransactions();
			await this._applyBirthdayHeightOption();
			return ok(true);
		} catch (e) {
			return err(e);
		}
	}

	/**
	 * The staged send is a per-call working area, never a draft to restore,
	 * and this wallet never writes it to storage. A copy an older version
	 * left behind can carry an earlier call's recipients (#1002) and, after a
	 * key sweep, the swept key pair (#1011). Drop it rather than keep it, in
	 * memory and in storage, and only write when there is something to drop.
	 * @private
	 * @async
	 * @returns {Promise<void>}
	 */
	private async _scrubStoredSendTransaction(): Promise<void> {
		const stored = this._data.transaction;
		if (!stored?.inputs?.length && !stored?.outputs?.length) return;
		this._data.transaction = getDefaultSendTransaction();
		await this.saveWalletData('transaction', this._data.transaction);
	}

	/**
	 * Brings records stored by older versions to the current shape once,
	 * writing only a map that held such a record. After a refused write the
	 * next load does it again. Records formatted before inputs were trimmed
	 * still carry every input's scriptSig and witness, which each later save
	 * of their map writes again. Records formatted before the sats fields
	 * existed get them from their BTC fields.
	 * @private
	 * @async
	 * @returns {Promise<void>}
	 */
	private async _upgradeStoredTransactions(): Promise<void> {
		for (const key of ['transactions', 'unconfirmedTransactions'] as const) {
			const records = this._data[key];
			let changed = false;
			for (const record of Object.values(records)) {
				if (!record) continue;
				if (Array.isArray(record.vin) && hasUntrimmedInputs(record.vin)) {
					record.vin = trimInputs(record.vin);
					changed = true;
				}
				for (const [btc, sats] of SATS_FIELDS) {
					if (typeof record[sats] === 'number') continue;
					record[sats] = btcToSats(record[btc]);
					changed = true;
				}
			}
			if (changed) await this.saveWalletData(key, records);
		}
	}

	/**
	 * Ensure we are not overwriting wallet data of a different wallet by checking that the wallet id's match.
	 * @private
	 * @async
	 * @param {string} id
	 * @returns {Promise<Result<string>>}
	 */
	private async storageIdCheck(id: string): Promise<Result<string>> {
		const res = await this._readStoredValue('id');
		if (res.isErr()) return err(res.error);
		// No id found, it is safe to save to storage.
		if (!res.value) {
			// Save id to storage. Without it the next wallet created under this
			// name finds no id either, and writes over this one's data.
			this._data.id = id;
			const saved = await this.saveWalletData('id', id);
			if (saved.isErr()) {
				return err(
					saved.error.code,
					`Unable to save the wallet id: ${saved.error.message}`,
					saved.error
				);
			}
			return ok('Saved ID to storage.');
		}
		// If the ID saved in storage does not match return an error and notify the developer.
		if (res.value !== id) {
			const msg =
				'Mismatched id found in storage. Change the wallet name or delete the old wallet from storage and try again.';
			this.logger.warn(msg);
			return err(msg);
		}
		return ok("ID's match, it's safe to continue.");
	}

	/**
	 * Returns the key used for storing wallet data in the key/value pair.
	 * @returns {string}
	 * @param key
	 */
	public getWalletDataKey<K extends TWalletDataKeys>(
		key: K
	): TWalletStorageKey<K> {
		return getWalletDataStorageKey(
			this.name,
			this._network,
			key,
			Number(this._account)
		);
	}

	/**
	 * Merges a birthdayHeight passed to Wallet.create with the stored value.
	 * The EARLIEST non-zero value wins: moving a birthday later could let a
	 * future height-bounded backend skip real history, so it is never allowed.
	 * @private
	 * @returns {Promise<void>}
	 */
	private async _applyBirthdayHeightOption(): Promise<void> {
		if (this._birthdayHeightOption === undefined) return;
		const stored = this._data.birthdayHeight ?? 0;
		const next =
			stored > 0
				? Math.min(stored, this._birthdayHeightOption)
				: this._birthdayHeightOption;
		if (next !== stored) {
			this._data.birthdayHeight = next;
			await this.saveWalletData('birthdayHeight', next);
		}
	}

	/**
	 * Reads one stored value. A key the storage does not hold is ok(undefined).
	 * A read that failed is an error: starting from the default would let the
	 * next save overwrite what could not be read. resetOnReadFailure opts back
	 * into treating it as missing.
	 * @private
	 * @param {K} key
	 * @returns {Promise<Result<IWalletData[K] | undefined>>}
	 */
	private async _readStoredValue<K extends keyof IWalletData>(
		key: K
	): Promise<Result<IWalletData[K] | undefined>> {
		let res: Result<IWalletData[K] | undefined>;
		try {
			res = await this._getData<K>(this.getWalletDataKey(key));
		} catch (e) {
			res = err(e instanceof Error ? e : String(e));
		}
		if (res.isOk()) return ok(res.value);
		const msg = `Unable to read wallet data from storage (${key}): ${res.error.message}`;
		if (!this._resetOnReadFailure) return err(msg);
		this.logger.warn(`${msg}. Using the default (resetOnReadFailure).`);
		return ok(undefined);
	}

	/**
	 * Gets the wallet data object from storage. A key the storage does not
	 * hold falls back to its default; a read that failed fails the whole load.
	 * @returns {Promise<Result<IWalletData>>}
	 */
	public async getWalletData(): Promise<Result<IWalletData>> {
		try {
			const walletDataKeys = getDefaultWalletDataKeys();
			const walletData: IWalletData = getDefaultWalletData();
			const readErrors = await Promise.all(
				walletDataKeys.map(async (key): Promise<Error | undefined> => {
					const readRes = await this._readStoredValue(key);
					if (readRes.isErr()) return readRes.error;
					const data = readRes.value ?? walletData[key];
					switch (key) {
						case 'id':
							walletData[key] = data as string;
							break;
						case 'addressType':
							walletData[key] = data as EAddressType;
							break;
						case 'addresses':
						case 'changeAddresses':
							walletData[key] = data as TAddressTypeContent<IAddresses>;
							break;
						case 'addressIndex':
						case 'changeAddressIndex':
							walletData[key] = data as TAddressTypeContent<IAddress>;
							break;
						case 'lastUsedAddressIndex':
						case 'lastUsedChangeAddressIndex':
							walletData[key] = data as TAddressTypeContent<IAddress>;
							break;
						case 'utxos':
							walletData[key] = data as IUtxo[];
							break;
						case 'blacklistedUtxos':
							walletData[key] = data as IUtxo[];
							break;
						case 'unconfirmedTransactions':
						case 'transactions':
							walletData[key] = data as IFormattedTransactions;
							break;
						case 'transaction':
							walletData[key] = data as ISendTransaction;
							break;
						case 'balance':
							walletData[key] = data as number;
							break;
						case 'header':
							walletData[key] = data as IHeader;
							break;
						case 'boostedTransactions':
							walletData[key] = data as IBoostedTransactions;
							break;
						case 'selectedFeeId':
							walletData[key] = data as EFeeId;
							break;
						case 'feeEstimates':
							walletData[key] = data as IOnchainFees;
							break;
						case 'addressLabels':
							walletData[key] = data as TAddressLabels;
							break;
						case 'birthdayHeight':
							walletData[key] = data as number;
							break;
						default:
							this.logger.warn(`Unhandled key in getWalletData: ${key}`);
							break;
					}
					return undefined;
				})
			);
			const readError = readErrors.find((e) => e !== undefined);
			if (readError) return err(readError);
			return ok(walletData);
		} catch (e) {
			this.logger.error('Failed to get wallet data.', e);
			return err(e);
		}
	}

	/**
	 * Returns the Network object of the currently selected network (bitcoin or testnet).
	 * @param {Network} [network]
	 * @returns {BitcoinJsNetwork}
	 */
	private getBitcoinNetwork(network?: Network): BitcoinJsNetwork {
		if (!network) network = this._network;
		return toBitcoinJsNetwork(network);
	}

	/**
	 * Ensures the provided mnemonic matches the one stored in the wallet and is valid.
	 * @param mnemonic
	 * @returns {boolean}
	 */
	isValid(mnemonic: string): boolean {
		return (
			!!this._mnemonic &&
			mnemonic === this._mnemonic &&
			validateMnemonic(mnemonic)
		);
	}

	/**
	 * Derives the key pair (public only for watch-only wallets) for a given
	 * full derivation path.
	 * @param {string} path
	 * @returns {BIP32Interface}
	 * @private
	 */
	private _derivePathKeyPair(path: string): BIP32Interface {
		if (this._root) return this._deriveCached(this._root, path);
		return this._deriveWatchOnlyNode(path);
	}

	/**
	 * Derives `path` from `node`, which is _root, or _accountNode for a
	 * watch-only wallet, through the branch nodes in _branches.
	 * @param {BIP32Interface} node
	 * @param {string} path
	 * @returns {BIP32Interface}
	 * @private
	 */
	private _deriveCached(node: BIP32Interface, path: string): BIP32Interface {
		if (this._branches.size >= MAX_CACHED_BRANCHES) this._branches.clear();
		return derivePathCached(node, path, this._branches);
	}

	/**
	 * Watch-only wallets hold the account-level xpub, so only the public
	 * change/index segments of a full path can be derived. The path's purpose
	 * must match the wallet's address type.
	 * @param {string} path
	 * @returns {BIP32Interface}
	 * @private
	 */
	private _deriveWatchOnlyNode(path: string): BIP32Interface {
		if (!this._accountNode) {
			throw new Error('Watch-only account node is unavailable.');
		}
		const segments = path.replace(/'/g, '').split('/');
		if (segments.length !== 6) {
			throw new Error(
				`Watch-only wallets require a full path (m/purpose'/coin'/account'/change/index): ${path}`
			);
		}
		const expectedPathRes = getKeyDerivationPathObject({
			path: addressTypes[this.addressType].path,
			network: this._network
		});
		if (expectedPathRes.isErr()) throw expectedPathRes.error;
		if (segments[1] !== expectedPathRes.value.purpose) {
			throw new Error(
				`This watch-only wallet only derives ${this.addressType} paths (purpose ${expectedPathRes.value.purpose}'), received: ${path}`
			);
		}
		const change = Number(segments[4]);
		const index = Number(segments[5]);
		if (
			!Number.isInteger(change) ||
			!Number.isInteger(index) ||
			change < 0 ||
			index < 0
		) {
			throw new Error(`Invalid change/index segments in path: ${path}`);
		}
		return this._deriveCached(this._accountNode, `${change}/${index}`);
	}

	/**
	 * Returns a public-only BIP32 node for the given full derivation path.
	 * @param {string} path
	 * @returns {Result<BIP32Interface>}
	 */
	public derivePublicNode(path: string): Result<BIP32Interface> {
		try {
			if (this._root) {
				return ok(this._deriveCached(this._root, path).neutered());
			}
			return ok(this._deriveWatchOnlyNode(path));
		} catch (e) {
			return err(e);
		}
	}

	/**
	 * Returns the fingerprint external signers should match against. For full
	 * wallets this is the master fingerprint. Watch-only wallets use the
	 * caller-supplied masterFingerprint when one was provided at creation;
	 * otherwise they fall back to the xpub's parent fingerprint (which
	 * hardware signers will refuse to match, but is all that is derivable
	 * from the xpub alone).
	 * @returns {Buffer}
	 */
	public getMasterFingerprint(): Buffer {
		if (this._root) return Buffer.from(this._root.fingerprint);
		if (this._keyOrigin) return Buffer.from(this._keyOrigin.fingerprint);
		const fingerprint = Buffer.alloc(4);
		fingerprint.writeUInt32BE(this._accountNode?.parentFingerprint ?? 0, 0);
		return fingerprint;
	}

	/**
	 * Rewrites a wallet-derived full path (m/purpose'/coin'/account'/change/
	 * index) onto the watch-only key's true origin path, so PSBT
	 * bip32_derivation entries pair the supplied master fingerprint with the
	 * path that fingerprint's device actually uses. Returns the path
	 * unchanged for full wallets or when no origin path was supplied.
	 * @param {string} path
	 * @returns {string}
	 */
	public mapPathToKeyOrigin(path: string): string {
		if (this._root || !this._keyOrigin?.path) return path;
		const segments = path.replace(/^m\//i, '').split('/');
		// The account xpub derives change/index only; keep the last two
		// (non-hardened) segments and graft them onto the true origin.
		if (segments.length < 2) return path;
		const suffix = segments.slice(-2).join('/');
		return `m/${this._keyOrigin.path}/${suffix}`;
	}

	/**
	 * Returns the address for the specified path and address type.
	 * @param {string} path
	 * @param {EAddressType} addressType
	 * @returns {IGetAddressResponse}
	 * @private
	 */
	private async _getAddress(
		path: string,
		addressType: EAddressType
	): Promise<Result<IGetAddressResponse>> {
		try {
			if (addressType === EAddressType.p2wsh) {
				if (!this._multisig) {
					return err(
						'p2wsh addresses require a multisig wallet (Wallet.createMultisig).'
					);
				}
				const payment = this.getMultisigPayment(path);
				if (payment.isErr()) return err(payment.error);
				return ok({
					address: payment.value.address,
					publicKey: payment.value.publicKey,
					path
				});
			}
			if (this._customGetAddress) {
				const data = {
					path,
					type: addressType,
					selectedNetwork: toElectrumNetwork(this._network)
				};
				const res = await this._customGetAddress(data);
				if (res.isErr()) return err(res.error);
				return ok(res.value);
			}
			const keyPair = this._derivePathKeyPair(path);
			const network = this.getBitcoinNetwork(this._network);
			const addressInfo = getAddressFromKeyPair({
				keyPair,
				addressType,
				network
			});
			if (addressInfo.isErr()) return err(addressInfo.error);
			return ok({
				...addressInfo.value,
				path
			});
		} catch (e) {
			return err(e);
		}
	}

	/**
	 * Returns a single Bitcoin address based on the provided address type,
	 * index and whether it is a change address.
	 * @param {TKeyDerivationIndex} [index]
	 * @param {boolean} [changeAddress]
	 * @param {EAddressType} [addressType]
	 * @returns {string}
	 */
	public async getAddress({
		index,
		changeAddress = false,
		addressType = this.addressType
	}: IGetAddress = {}): Promise<string> {
		try {
			if (index === undefined) {
				const addressIndex = this._data.addressIndex[addressType];
				index = addressIndex.index >= 0 ? String(addressIndex.index) : '0';
			}
			const pathRes = getKeyDerivationPathString({
				addressType,
				changeAddress,
				index,
				accountType: this._account,
				network: this._network
			});
			if (pathRes.isErr()) {
				return '';
			}
			const path = pathRes.value;
			const res = await this._getAddress(path, addressType);
			if (res.isErr()) return '';
			return res.value.address;
		} catch {
			return '';
		}
	}

	/**
	 * Get address for a given keyPair, network and type.
	 * @param {string} path
	 * @param {EAddressType} addressType
	 * @returns {Promise<Result<string>>}
	 */
	public async getAddressByPath({
		path,
		addressType
	}: IGetAddressByPath): Promise<Result<IGetAddressResponse>> {
		if (!path) {
			return err('No path specified');
		}
		if (!addressType) {
			const res = getAddressTypeFromPath(path);
			if (res.isErr()) return err(res.error);
			addressType = res.value;
		}
		try {
			const getAddressRes = await this._getAddress(path, addressType);
			if (getAddressRes.isErr()) return err('Unable to get address.');
			return ok(getAddressRes.value);
		} catch (e) {
			return err(e);
		}
	}

	/**
	 * Attempts to connect to the specified Electrum server(s).
	 * @param {TServer | TServer[]} servers
	 * @returns {Promise<Result<string>>}
	 */
	public async connectToElectrum(
		servers?: TServer | TServer[]
	): Promise<Result<string>> {
		if (this.remainOffline) {
			return err('The wallet was created with remainOffline.');
		}
		const res = await this.electrum.connectToElectrum({
			network: this._network,
			servers: servers ?? this.electrumOptions?.servers
		});
		let msg = 'Unable to connect to Electrum server.';
		if (res.isErr()) {
			this.logger.warn(msg);
			return err(msg);
		}
		msg = 'Connected to Electrum server.';
		return ok(msg);
	}

	/**
	 * Asks Electrum for the balance of the specified address.
	 * @param {string} address
	 * @returns {Promise<Result<IGetAddressBalanceRes>>}
	 */
	public async fetchAddressBalance(
		address: string
	): Promise<Result<IGetAddressBalanceRes>> {
		const scriptHash = await this.getScriptHash({
			address,
			network: this._network
		});
		const res = await this.electrum.getAddressBalance(scriptHash);
		if (res.error) return err('Unable to get address balance at this time.');
		return ok({ unconfirmed: res.unconfirmed, confirmed: res.confirmed });
	}

	/**
	 * Asks Electrum for the combined balance of the provided addresses.
	 * @async
	 * @param {string[]} addresses
	 * @returns {Promise<Result<number>>}
	 */
	public async fetchAddressesBalance(
		addresses: string[] = []
	): Promise<Result<number>> {
		try {
			const network = this._network;
			const scriptHashes = await Promise.all(
				addresses.map(async (address) => {
					return await this.getScriptHash({ address, network });
				})
			);
			const res =
				await this.electrum.getAddressScriptHashBalances(scriptHashes);
			if (res.error || typeof res.data === 'string') {
				return err(JSON.stringify(res.data));
			}
			return ok(
				res.data.reduce((acc, cur) => {
					return (
						acc +
						Number(cur.result?.confirmed ?? 0) +
						Number(cur.result?.unconfirmed ?? 0)
					);
				}, 0) || 0
			);
		} catch (e) {
			return err(e);
		}
	}

	/**
	 * Get scriptHash for a given address
	 * @param {string} address
	 * @param {Network} network
	 * @returns {Promise<string>}
	 */
	public async getScriptHash({
		address,
		network
	}: {
		address: string;
		network: Network;
	}): Promise<string> {
		if (this._customGetScriptHash) {
			const selectedNetwork = toElectrumNetwork(network);
			return await this._customGetScriptHash({ address, selectedNetwork });
		}
		return getScriptHash({ address, network });
	}

	/**
	 * Returns private key for the provided path.
	 * @param path
	 * @returns {string}
	 */
	getPrivateKey(path: string): string {
		if (!this._root) throw new WatchOnlySigningError();
		const keyPair = this._deriveCached(this._root, path);
		return keyPair.toWIF();
	}

	/**
	 * Asks Electrum for the balance of the specified scriptHash.
	 * @param {string} scriptHash
	 * @returns {Promise<Result<IGetAddressBalanceRes>>}
	 */
	public async fetchScriptHashBalance(
		scriptHash: string
	): Promise<Result<IGetAddressBalanceRes>> {
		const res = await this.electrum.getAddressBalance(scriptHash);
		if (res.error) return err('Unable to get address balance at this time.');
		return ok({ unconfirmed: res.unconfirmed, confirmed: res.confirmed });
	}

	/**
	 * Returns the known balance from storage.
	 * @returns {number}
	 */
	public getBalance(): number {
		return this._data.balance ?? 0;
	}

	/**
	 * Generates a series of addresses based on the specified params.
	 * @async
	 * @param {string} selectedWallet - Wallet ID
	 * @param {number} [addressAmount] - Number of addresses to generate.
	 * @param {number} [changeAddressAmount] - Number of changeAddresses to generate.
	 * @param {number} [addressIndex] - What index to start generating addresses at.
	 * @param {number} [changeAddressIndex] - What index to start generating changeAddresses at.
	 * @param {string} [keyDerivationPath] - The path to generate addresses from.
	 * @param {string} [addressType] - Determines what type of address to generate (p2pkh, p2sh, p2wpkh).
	 * @returns {Promise<Result<IGenerateAddressesResponse>>}
	 */
	public async generateAddresses({
		addressAmount = 10,
		changeAddressAmount = 10,
		addressIndex = 0,
		changeAddressIndex = 0,
		keyDerivationPath,
		addressType = this.addressType
	}: IGenerateAddresses): Promise<Result<IGenerateAddressesResponse>> {
		const network = this._network;
		try {
			if (!keyDerivationPath) {
				// Set derivation path accordingly based on address type.
				const keyDerivationPathResponse = getKeyDerivationPath({
					network,
					addressType
				});
				if (keyDerivationPathResponse.isErr())
					return err(keyDerivationPathResponse.error);
				keyDerivationPath = keyDerivationPathResponse.value;
				keyDerivationPath.account = this._account;
			}

			const addresses = {} as IAddresses;
			const changeAddresses = {} as IAddresses;
			const addressArray = new Array(addressAmount).fill(null);
			const changeAddressArray = new Array(changeAddressAmount).fill(null);

			await Promise.all(
				addressArray.map(async (_item, i) => {
					const index = i + addressIndex;
					const path = { ...keyDerivationPath };
					path.index = `${index}`;
					const addressPath = formatKeyDerivationPath({
						path,
						network,
						changeAddress: false,
						index: `${index}`
					});
					if (addressPath.isErr()) {
						throw addressPath.error;
					}
					const address = await this.getAddressByPath({
						path: addressPath.value.pathString
					});
					if (address.isErr()) {
						throw address.error;
					}
					const scriptHash = await this.getScriptHash({
						address: address.value.address,
						network
					});
					if (!scriptHash) {
						throw new Error('Unable to get script hash.');
					}
					addresses[scriptHash] = {
						...address.value,
						index,
						scriptHash
					};
				})
			);

			await Promise.all(
				changeAddressArray.map(async (_item, i) => {
					const index = i + changeAddressIndex;
					const path = { ...keyDerivationPath };
					path.index = `${index}`;
					const changeAddressPath = formatKeyDerivationPath({
						path,
						network,
						changeAddress: true,
						index: `${index}`
					});
					if (changeAddressPath.isErr()) {
						throw changeAddressPath.error;
					}

					const address = await this.getAddressByPath({
						path: changeAddressPath.value.pathString
					});
					if (address.isErr()) {
						throw address.error;
					}
					const scriptHash = await this.getScriptHash({
						address: address.value.address,
						network
					});
					if (!scriptHash) {
						throw new Error('Unable to get script hash.');
					}
					changeAddresses[scriptHash] = {
						...address.value,
						index,
						scriptHash
					};
				})
			);

			return ok({ addresses, changeAddresses });
		} catch (e) {
			return err(e);
		}
	}

	/**
	 * Ensures the connection to Electrum is still available.
	 * Will attempt to reconnect if not initially available.
	 * @returns {Promise<Result<string>>}
	 */
	public async checkElectrumConnection(): Promise<Result<string>> {
		// stop() disconnected on purpose, so this is not a connection to repair.
		// The refresh its deadline abandoned resumes through here, and dialling
		// again would clear Electrum's own _disconnected flag and leave a socket
		// running behind a wallet that has shut down.
		if (this._stopped) return err('Wallet stopped.');
		const isConnected = this.electrum.connectedToElectrum;
		if (!isConnected) {
			return await this.connectToElectrum();
		}
		// A refresh reaches this before each of its steps, and the step before
		// has usually just been answered.
		if (this.electrum.answeredRecently())
			return ok('Is connected to Electrum.');
		// Ensure we're connected by pinging the server.
		const pingRes = await this.electrum.isConnected();
		if (pingRes) return ok('Is connected to Electrum.Z');
		return err('Failed Electrum connection check.');
	}

	/**
	 * Scans Electrum for the given address type's first unused receive and
	 * change addresses.
	 * @param {EAddressType} addressType
	 * @param {TAddressScan} [scan] A refresh's scan, which collects the history
	 * answered and leaves the UTXOs to the refresh's own scan. Without one,
	 * the UTXOs on the addresses the extension rounds reach are listed before
	 * this returns.
	 * @returns {Promise<Result<IGetNextAvailableAddressResponse>>}
	 */
	public async fetchNextAvailableAddress(
		addressType?: EAddressType,
		scan?: TAddressScan
	): Promise<Result<IGetNextAvailableAddressResponse>> {
		if (scan) return this.scanNextAvailableAddress(addressType, scan);
		const own: TAddressScan = {
			history: new Map(),
			current: () => false,
			utxoAddresses: {}
		};
		const res = await this.scanNextAvailableAddress(addressType, own);
		if (Object.keys(own.utxoAddresses).length) {
			await this.refreshUtxos({
				addressTypesToCheck: [],
				additionalScriptHashes: own.utxoAddresses
			});
		}
		return res;
	}

	/**
	 * The gap-limit scan behind fetchNextAvailableAddress.
	 * @private
	 * @param {EAddressType} [addressType]
	 * @param {TAddressScan} scan
	 * @returns {Promise<Result<IGetNextAvailableAddressResponse>>}
	 */
	private async scanNextAvailableAddress(
		addressType: EAddressType | undefined,
		scan: TAddressScan
	): Promise<Result<IGetNextAvailableAddressResponse>> {
		const checkRes = await this.checkElectrumConnection();
		if (checkRes.isErr()) return err(checkRes.error);
		try {
			const network = this._network;
			addressType = addressType ?? this.addressType;
			const currentWallet = this._data;
			const { path } = addressTypes[addressType]; // Assuming addressTypes is globally defined.
			const result = formatKeyDerivationPath({ path, network });

			if (result.isErr()) {
				return err(result.error);
			}

			const { pathObject: keyDerivationPath } = result.value;
			keyDerivationPath.account = this._account;

			//The currently known/stored address index.
			let addressIndex = currentWallet.addressIndex[addressType];
			let lastUsedAddressIndex =
				currentWallet.lastUsedAddressIndex[addressType];
			let changeAddressIndex = currentWallet.changeAddressIndex[addressType];
			let lastUsedChangeAddressIndex =
				currentWallet.lastUsedChangeAddressIndex[addressType];

			// A call that gets here before the first refresh has stored any
			// addresses finds a chain with none. That chain reads as -1, so its
			// first window is derived below.
			const highestIndex = (stored: IAddress[]): number =>
				stored.reduce((highest, { index }) => Math.max(highest, index), -1);
			// Read from the map, not from what addAddresses answered: a refresh
			// running beside this call may have stored the same window first, and
			// addAddresses answers only the addresses it added itself.
			const lowestAddress = (stored: IAddresses): IAddress | undefined =>
				Object.values(stored).sort((a, b) => a.index - b.index)[0];
			const storedAbove = (
				stored: IAddresses,
				checked: number,
				through: number
			): IAddresses => {
				const found: IAddresses = {};
				for (const address of Object.values(stored)) {
					if (address.index > checked && address.index <= through) {
						found[address.scriptHash] = address;
					}
				}
				return found;
			};
			const originalHighestStoredIndex = highestIndex(
				Object.values(currentWallet.addresses[addressType])
			);
			const originalHighestStoredChangeIndex = highestIndex(
				Object.values(currentWallet.changeAddresses[addressType])
			);

			const addressIndexDiff = getAddressIndexDiff(
				originalHighestStoredIndex,
				lastUsedAddressIndex.index
			);
			const addressesToGenerate =
				this.gapLimitOptions.lookAhead - addressIndexDiff;
			if (addressesToGenerate > 0) {
				// Every address below this one is already stored.
				const generatedAddresses = await this.addAddresses({
					addressAmount: addressesToGenerate,
					addressIndex: originalHighestStoredIndex + 1,
					changeAddressAmount: 0,
					keyDerivationPath,
					addressType,
					saveAddresses: false
				});
				if (generatedAddresses.isErr()) {
					return err(generatedAddresses.error);
				}
				this.markGrownAddressMaps(generatedAddresses.value);
			}
			if (addressIndex.index < 0) {
				const lowest = lowestAddress(this._data.addresses[addressType]);
				if (lowest && lowest.index >= 0) addressIndex = lowest;
			}

			const changeAddressIndexDiff = getAddressIndexDiff(
				originalHighestStoredChangeIndex,
				lastUsedChangeAddressIndex.index
			);
			const changeAddressesToGenerate =
				this.gapLimitOptions.lookAheadChange - changeAddressIndexDiff;

			if (changeAddressesToGenerate > 0) {
				const generatedAddresses = await this.addAddresses({
					addressAmount: 0,
					changeAddressAmount: changeAddressesToGenerate,
					changeAddressIndex: originalHighestStoredChangeIndex + 1,
					keyDerivationPath,
					addressType,
					saveAddresses: false
				});
				if (generatedAddresses.isErr()) {
					return err(generatedAddresses.error);
				}
				this.markGrownAddressMaps(generatedAddresses.value);
			}
			if (changeAddressIndex.index < 0) {
				const lowest = lowestAddress(this._data.changeAddresses[addressType]);
				if (lowest && lowest.index >= 0) changeAddressIndex = lowest;
			}

			// Save any addresses that have been created thus far if necessary.
			await this.saveGrownAddressMaps();

			let addresses = filterAddressesObjForGapLimit({
				addresses: this._data.addresses[addressType],
				index: addressIndex.index,
				gapLimitOptions: this.gapLimitOptions,
				change: false
			});
			let changeAddresses = filterAddressesObjForGapLimit({
				addresses: this._data.changeAddresses[addressType],
				index: changeAddressIndex.index,
				gapLimitOptions: this.gapLimitOptions,
				change: true
			});

			//Store all addresses that are to be searched and used in this method.
			let allAddresses = Object.values(addresses).filter(
				({ index }) => index >= addressIndex.index
			);

			let addressesToScan = allAddresses;

			//Store all change addresses that are to be searched and used in this method.
			let allChangeAddresses = Object.values(changeAddresses).filter(
				({ index }) => index >= changeAddressIndex.index
			);
			let changeAddressesToScan = allChangeAddresses;

			//Prep for batch request
			let combinedAddressesToScan = [
				...addressesToScan,
				...changeAddressesToScan
			];

			let foundLastUsedAddress = false;
			let foundLastUsedChangeAddress = false;
			let addressHasBeenUsed = false;
			let changeAddressHasBeenUsed = false;

			// If an error occurs, return last known/available indexes. Not once
			// the scan has found an address at or past them used: they would
			// answer that used address.
			const known = ok({
				addressIndex,
				lastUsedAddressIndex,
				changeAddressIndex,
				lastUsedChangeAddressIndex
			});
			const lastKnownIndexes = (
				error: Error | string
			): Result<IGetNextAvailableAddressResponse> =>
				addressHasBeenUsed || changeAddressHasBeenUsed ? err(error) : known;

			while (!foundLastUsedAddress || !foundLastUsedChangeAddress) {
				//Check if transactions are pending in the mempool.
				const addressHistory = await this.electrum.getAddressHistory({
					scriptHashes: combinedAddressesToScan,
					answered: scan.history
				});

				if (addressHistory.isErr()) {
					this.logger.warn(addressHistory.error.message);
					return lastKnownIndexes(addressHistory.error);
				}

				const txHashes = addressHistory.value;

				const highestUsedIndex = getHighestUsedIndexFromTxHashes({
					txHashes,
					addresses,
					changeAddresses,
					addressIndex: lastUsedAddressIndex,
					changeAddressIndex: lastUsedChangeAddressIndex
				});

				if (highestUsedIndex.isErr()) {
					this.logger.warn(highestUsedIndex.error.message);
					return lastKnownIndexes(highestUsedIndex.error);
				}

				if (highestUsedIndex.value.foundAddressIndex) {
					lastUsedAddressIndex = highestUsedIndex.value.addressIndex;
					addressIndex = highestUsedIndex.value.addressIndex;
					addressHasBeenUsed = true;
				}
				if (highestUsedIndex.value.foundChangeAddressIndex) {
					lastUsedChangeAddressIndex =
						highestUsedIndex.value.changeAddressIndex;
					changeAddressIndex = highestUsedIndex.value.changeAddressIndex;
					changeAddressHasBeenUsed = true;
				}

				// A script hash the server failed is left out of the history, just
				// as an unused one is, and only the answered ones are added to
				// scan.history. Counted toward the gap, it could hide a used address.
				if (
					combinedAddressesToScan.some(
						({ scriptHash }) => !scan.history.has(scriptHash)
					)
				) {
					const unanswered =
						'Electrum did not answer the history of every address checked.';
					this.logger.warn(unanswered);
					return lastKnownIndexes(unanswered);
				}

				const {
					addressIndex: highestUsedAddressIndex,
					changeAddressIndex: highestUsedChangeAddressIndex
				} = highestUsedIndex.value;
				// Only history this scan was answered proves a gap. The stored maps
				// can run past it, as when a refresh beside this call extends them.
				const checkedIndex = highestIndex(allAddresses);
				const checkedChangeIndex = highestIndex(allChangeAddresses);

				if (
					getAddressIndexDiff(highestUsedAddressIndex.index, checkedIndex) >=
					this.gapLimitOptions.lookAhead
				) {
					foundLastUsedAddress = true;
				}

				if (
					getAddressIndexDiff(
						highestUsedChangeAddressIndex.index,
						checkedChangeIndex
					) >= this.gapLimitOptions.lookAheadChange
				) {
					foundLastUsedChangeAddress = true;
				}

				if (foundLastUsedAddress && foundLastUsedChangeAddress) {
					//Increase index by one if the current index was found in a txHash or is greater than the previous index.
					let newAddressIndex = addressIndex.index;
					if (
						highestUsedAddressIndex.index > addressIndex.index ||
						addressHasBeenUsed
					) {
						const index = highestUsedAddressIndex.index;
						if (highestUsedAddressIndex && index >= 0) {
							lastUsedAddressIndex = highestUsedAddressIndex;
						}
						newAddressIndex = index >= 0 ? index + 1 : index;
					}

					let newChangeAddressIndex = changeAddressIndex.index;
					if (
						highestUsedChangeAddressIndex.index > changeAddressIndex.index ||
						changeAddressHasBeenUsed
					) {
						const index = highestUsedChangeAddressIndex.index;
						if (highestUsedChangeAddressIndex && index >= 0) {
							lastUsedChangeAddressIndex = highestUsedChangeAddressIndex;
						}
						newChangeAddressIndex = index >= 0 ? index + 1 : index;
					}

					//Find and return the new address index.
					const nextAvailableAddress = Object.values(allAddresses).find(
						({ index }) => index === newAddressIndex
					);
					//Find and return the new change address index.
					const nextAvailableChangeAddress = Object.values(
						allChangeAddresses
					).find(({ index }) => index === newChangeAddressIndex);
					if (!nextAvailableAddress || !nextAvailableChangeAddress) {
						return lastKnownIndexes(
							'Unable to find the next available address.'
						);
					}
					await this.saveGrownAddressMaps();
					return ok({
						addressIndex: nextAvailableAddress,
						lastUsedAddressIndex,
						changeAddressIndex: nextAvailableChangeAddress,
						lastUsedChangeAddressIndex
					});
				}

				// Each round checks the addresses after the last one checked, read
				// from the map as the first window was. A round that cannot store
				// them would check nothing new and repeat forever.
				//Create receiving addresses for the next round
				if (!foundLastUsedAddress) {
					const addressAmount =
						this.gapLimitOptions.lookAhead -
						getAddressIndexDiff(highestUsedAddressIndex.index, checkedIndex);
					const newAddresses = await this.addAddresses({
						addressAmount,
						changeAddressAmount: 0,
						addressIndex: checkedIndex + 1,
						changeAddressIndex: 0,
						keyDerivationPath,
						addressType,
						saveAddresses: false
					});
					if (newAddresses.isErr()) return err(newAddresses.error);
					this.markGrownAddressMaps(newAddresses.value);
					addresses = storedAbove(
						this._data.addresses[addressType],
						checkedIndex,
						checkedIndex + addressAmount
					);
				}
				//Create change addresses for the next round
				if (!foundLastUsedChangeAddress) {
					const changeAddressAmount =
						this.gapLimitOptions.lookAheadChange -
						getAddressIndexDiff(
							highestUsedChangeAddressIndex.index,
							checkedChangeIndex
						);
					const newChangeAddresses = await this.addAddresses({
						addressAmount: 0,
						changeAddressAmount,
						addressIndex: 0,
						changeAddressIndex: checkedChangeIndex + 1,
						keyDerivationPath,
						addressType,
						saveAddresses: false
					});
					if (newChangeAddresses.isErr()) {
						return err(newChangeAddresses.error);
					}
					this.markGrownAddressMaps(newChangeAddresses.value);
					changeAddresses = storedAbove(
						this._data.changeAddresses[addressType],
						checkedChangeIndex,
						checkedChangeIndex + changeAddressAmount
					);
				}

				// Store newly created addresses to scan in the next round.
				addressesToScan = Object.values(addresses);
				changeAddressesToScan = Object.values(changeAddresses);
				combinedAddressesToScan = [
					...addressesToScan,
					...changeAddressesToScan
				];
				// Store the newly created addresses used for this method.
				allAddresses = [...allAddresses, ...addressesToScan];
				allChangeAddresses = [...allChangeAddresses, ...changeAddressesToScan];
				// Listed once, after the gap scan, since each listing also repeats
				// every UTXO the wallet holds. utxoScanAddresses picks the window
				// around the stored index, which the scan has not moved yet. The
				// window around the index the scan ends at does not reach back to
				// the middle rounds, so every address the rounds check is listed too.
				Object.assign(
					scan.utxoAddresses,
					this.electrum.utxoScanAddresses({
						addressIndex: addressIndex.index,
						changeAddressIndex: changeAddressIndex.index,
						addressTypesToCheck: [addressType]
					})
				);
				for (const address of [...allAddresses, ...allChangeAddresses]) {
					scan.utxoAddresses[address.scriptHash] = address;
				}
			}

			await this.saveGrownAddressMaps();

			return lastKnownIndexes('Unable to find the next available address.');
		} catch (e) {
			return err(e);
		}
	}

	// The address maps storage may hold an older copy of: grown by
	// fetchNextAvailableAddress and not saved yet, or whose last write failed.
	// Each map holds every address type, so saving one that is not marked
	// only writes storage the bytes it already has.
	private unsavedAddressMaps = new Set<'addresses' | 'changeAddresses'>();

	/**
	 * Marks the maps an addAddresses call grew, read from its answer, which
	 * holds only the addresses it stored.
	 * @private
	 * @param {IGenerateAddressesResponse} added
	 */
	private markGrownAddressMaps({
		addresses,
		changeAddresses
	}: IGenerateAddressesResponse): void {
		if (Object.keys(addresses).length) {
			this.unsavedAddressMaps.add('addresses');
		}
		if (Object.keys(changeAddresses).length) {
			this.unsavedAddressMaps.add('changeAddresses');
		}
	}

	/**
	 * Saves the address maps marked since their last successful save. A map
	 * whose write fails stays marked, so the next call tries it again.
	 * @private
	 * @async
	 * @returns {Promise<void>}
	 */
	private async saveGrownAddressMaps(): Promise<void> {
		const keys = [...this.unsavedAddressMaps];
		this.unsavedAddressMaps.clear();
		await Promise.all(keys.map((key) => this.saveAddressMap(key)));
	}

	/**
	 * Saves one address map, and marks it when the write fails so the next
	 * gap scan saves it again. Nothing else rewrites a map that has not grown.
	 * @private
	 * @async
	 * @param {'addresses' | 'changeAddresses'} key
	 * @returns {Promise<void>}
	 */
	private async saveAddressMap(
		key: 'addresses' | 'changeAddresses'
	): Promise<void> {
		const saved = await this.saveWalletData(key, this._data[key]);
		if (saved.isErr()) this.unsavedAddressMaps.add(key);
	}

	/**
	 * Returns the highest address and change address index stored in the app for the specified wallet and network.
	 * Retrives the highest stored address index for the provided address type.
	 * Errs when either chain has none stored, as before the first refresh.
	 * @param {EAddressType} addressType
	 * @returns {Result<{ addressIndex: IAddress; changeAddressIndex: IAddress }>}
	 */
	public getHighestStoredAddressIndex({
		addressType
	}: {
		addressType: EAddressType;
	}): Result<{
		addressIndex: IAddress;
		changeAddressIndex: IAddress;
	}> {
		try {
			const currentWallet = this._data;
			const addresses = Object.values(currentWallet.addresses[addressType]);
			const changeAddresses = Object.values(
				currentWallet.changeAddresses[addressType]
			);
			if (!addresses.length || !changeAddresses.length) {
				return err('No addresses stored yet.');
			}

			const addressIndex = addresses.reduce((prev, current) => {
				return prev.index > current.index ? prev : current;
			});

			const changeAddressIndex = changeAddresses.reduce((prev, current) =>
				prev.index > current.index ? prev : current
			);

			return ok({ addressIndex, changeAddressIndex });
		} catch (e) {
			return err(e);
		}
	}

	/**
	 * This method will generate addresses as specified and return an object of filtered addresses to ensure no duplicates are returned.
	 * @async
	 * @private
	 * @param {number} [addressAmount]
	 * @param {number} [changeAddressAmount]
	 * @param {number} [addressIndex]
	 * @param {number} [changeAddressIndex]
	 * @param {IKeyDerivationPath} [keyDerivationPath]
	 * @param {EAddressType} [addressType]
	 * @param {boolean} [saveAddresses] If true (default), will save new addresses to storage. When batching address-saves false is used.
	 * @returns {Promise<Result<IGenerateAddressesResponse>>}
	 */
	private async addAddresses({
		addressAmount = 5,
		changeAddressAmount = 5,
		addressIndex = 0,
		changeAddressIndex = 0,
		addressType = this.addressType,
		keyDerivationPath,
		saveAddresses = true
	}: IGenerateAddresses): Promise<Result<IGenerateAddressesResponse>> {
		const network = this._network;
		const electrum = this.electrum;
		const { path, type } = addressTypes[addressType];
		if (!keyDerivationPath) {
			const keyDerivationPathResponse = getKeyDerivationPathObject({
				path,
				network
			});
			if (keyDerivationPathResponse.isErr()) {
				return err(keyDerivationPathResponse.error);
			}
			keyDerivationPath = keyDerivationPathResponse.value;
			keyDerivationPath.account = this._account;
		}
		const generatedAddresses = await this.generateAddresses({
			addressAmount,
			changeAddressAmount,
			addressIndex,
			changeAddressIndex,
			keyDerivationPath,
			addressType: type
		});
		if (generatedAddresses.isErr()) {
			return err(generatedAddresses.error);
		}

		const removeDuplicateResponse = await this.removeDuplicateAddresses({
			addresses: generatedAddresses.value.addresses,
			changeAddresses: generatedAddresses.value.changeAddresses
		});
		if (removeDuplicateResponse.isErr()) {
			return err(removeDuplicateResponse.error);
		}
		// switchNetwork replaces the Electrum instance along with the data, so
		// addresses derived before it would be filed under the network that
		// replaced theirs (#1636).
		if (this.electrum !== electrum) {
			return err(
				'The wallet switched networks while the addresses were generated.'
			);
		}

		// Both maps are written, and their saves issued, before anything awaits,
		// so a switch cannot land between them.
		const addresses = removeDuplicateResponse.value.addresses;
		const changeAddresses = removeDuplicateResponse.value.changeAddresses;
		const grown: ('addresses' | 'changeAddresses')[] = [];
		if (Object.keys(addresses).length) {
			this._data.addresses[addressType] = {
				...this._data.addresses[addressType],
				...addresses
			};
			grown.push('addresses');
		}
		if (Object.keys(changeAddresses).length) {
			this._data.changeAddresses[addressType] = {
				...this._data.changeAddresses[addressType],
				...changeAddresses
			};
			grown.push('changeAddresses');
		}
		if (saveAddresses) {
			await Promise.all(grown.map((key) => this.saveAddressMap(key)));
		}

		return ok({ ...generatedAddresses.value, addressType: type });
	}

	/**
	 * This method will compare a set of specified addresses to the currently stored addresses and remove any duplicates.
	 * @private
	 * @async
	 * @param {IAddresses} addresses
	 * @param {IAddresses} changeAddresses
	 * @returns {Promise<Result<IGenerateAddressesResponse>>}
	 */
	private async removeDuplicateAddresses({
		addresses = {},
		changeAddresses = {}
	}: {
		addresses?: IAddresses;
		changeAddresses?: IAddresses;
	}): Promise<Result<IGenerateAddressesResponse>> {
		try {
			const currentWallet: IWalletData = this._data;
			const currentAddressTypeContent: TAddressTypeContent<IAddresses> =
				currentWallet.addresses;
			const currentChangeAddressTypeContent: TAddressTypeContent<IAddresses> =
				currentWallet.changeAddresses;

			//Remove any duplicate addresses.
			await Promise.all([
				objectKeys(currentAddressTypeContent).map(async (addressType) => {
					await Promise.all(
						objectKeys(addresses).map((scriptHash) => {
							if (scriptHash in currentAddressTypeContent[addressType]) {
								delete addresses[scriptHash];
							}
						})
					);
				}),

				objectKeys(currentChangeAddressTypeContent).map(async (addressType) => {
					await Promise.all(
						objectKeys(changeAddresses).map((scriptHash) => {
							if (scriptHash in currentChangeAddressTypeContent[addressType]) {
								delete changeAddresses[scriptHash];
							}
						})
					);
				})
			]);

			return ok({ addresses, changeAddresses });
		} catch (e) {
			return err(e);
		}
	}

	/**
	 * This method updates the next available (zero-balance) address & changeAddress index.
	 * @private
	 * @async
	 * @param {TAddressScan} scan The refresh's scan, shared by every type.
	 * @returns {Promise<Result<string>>}
	 */
	private async updateAddressIndexes(
		scan: TAddressScan
	): Promise<Result<string>> {
		const checkRes = await this.checkElectrumConnection();
		if (checkRes.isErr()) return err(checkRes.error);
		const currentWallet = this._data;
		// switchNetwork replaces the Electrum instance along with the data, so
		// a scan answered after it has looked up the network the wallet left,
		// and what it found would be written as this network's indexes (#1636).
		const electrum = this.electrum;
		const switched = new Error(
			'The wallet switched networks while the address indexes were scanned.'
		);

		let updated = false;

		const promises = this.addressTypesToMonitor.map(async (addressTypeKey) => {
			const response = await this.fetchNextAvailableAddress(
				addressTypeKey,
				scan
			);
			if (response.isErr()) {
				throw response.error;
			}
			const result = response.value;
			let addressIndex = currentWallet.addressIndex[addressTypeKey];
			let changeAddressIndex = currentWallet.changeAddressIndex[addressTypeKey];
			let lastUsedAddressIndex =
				currentWallet.lastUsedAddressIndex[addressTypeKey];
			let lastUsedChangeAddressIndex =
				currentWallet.lastUsedChangeAddressIndex[addressTypeKey];
			if (
				addressIndex.index < 0 ||
				changeAddressIndex.index < 0 ||
				result.addressIndex.index > addressIndex.index ||
				result.changeAddressIndex.index > changeAddressIndex.index ||
				result.lastUsedAddressIndex.index > lastUsedAddressIndex.index ||
				result.lastUsedChangeAddressIndex.index >
					lastUsedChangeAddressIndex?.index
			) {
				if (result.addressIndex) {
					addressIndex = result.addressIndex;
				}

				if (result.changeAddressIndex) {
					changeAddressIndex = result.changeAddressIndex;
				}

				if (result.lastUsedAddressIndex) {
					lastUsedAddressIndex = result.lastUsedAddressIndex;
				}

				if (result.lastUsedChangeAddressIndex) {
					lastUsedChangeAddressIndex = result.lastUsedChangeAddressIndex;
				}

				//Final check to ensure that both addresses and change addresses do not exceed the gap limit/scanning threshold.
				//If either does, we generate a new addresses and/or change address at +1 the last used index.
				const lastUsedIndex =
					lastUsedAddressIndex.index > 0 ? lastUsedAddressIndex.index : 0;
				const currentGap = Math.abs(addressIndex.index - lastUsedIndex);
				if (currentGap > this.gapLimitOptions.lookBehind) {
					const excessAmount = currentGap - this.gapLimitOptions.lookBehind;
					const newIndex = addressIndex.index - excessAmount;
					const _addressIndex = await this.generateAddresses({
						addressType: addressTypeKey,
						addressAmount: 1,
						changeAddressAmount: 0,
						addressIndex: newIndex
					});
					if (_addressIndex.isErr()) {
						return err(_addressIndex.error);
					}
					addressIndex = Object.values(_addressIndex.value.addresses)[0];
				}

				const lastUsedChangeIndex =
					lastUsedChangeAddressIndex.index > 0
						? lastUsedChangeAddressIndex.index
						: 0;
				const currentChangeAddressGap = Math.abs(
					changeAddressIndex.index - lastUsedChangeIndex
				);
				if (currentChangeAddressGap > this.gapLimitOptions.lookBehindChange) {
					// Clamp the CHANGE chain using the change gap/index, not the receive
					// chain's currentGap / addressIndex.index. The copy-pasted receive
					// variables here could place change past the gap (undiscoverable by
					// a standard restore) or reuse an address.
					const excessAmount =
						currentChangeAddressGap - this.gapLimitOptions.lookBehindChange;
					const newIndex = changeAddressIndex.index - excessAmount;
					const _changeAddressIndex = await this.generateAddresses({
						addressType: addressTypeKey,
						addressAmount: 0,
						changeAddressAmount: 1,
						changeAddressIndex: newIndex
					});
					if (_changeAddressIndex.isErr()) {
						return err(_changeAddressIndex.error);
					}
					changeAddressIndex = Object.values(
						_changeAddressIndex.value.changeAddresses
					)[0];
				}

				if (this.electrum !== electrum) throw switched;
				this.moveReceiveIndex(addressTypeKey, addressIndex);
				this._data.changeAddressIndex[addressTypeKey] = changeAddressIndex;
				this._data.lastUsedAddressIndex[addressTypeKey] = lastUsedAddressIndex;
				this._data.lastUsedChangeAddressIndex[addressTypeKey] =
					lastUsedChangeAddressIndex;
				updated = true;
			}
			return;
		});
		try {
			await Promise.all(promises);
			if (this.electrum !== electrum) throw switched;
			if (updated) {
				await Promise.all([
					this.saveReceiveIndex(),
					this.saveWalletData(
						'changeAddressIndex',
						this._data.changeAddressIndex
					),
					this.saveWalletData(
						'lastUsedAddressIndex',
						this._data.lastUsedAddressIndex
					),
					this.saveWalletData(
						'lastUsedChangeAddressIndex',
						this._data.lastUsedChangeAddressIndex
					)
				]);
			}
			return ok(
				updated ? 'Successfully updated indexes.' : 'No update needed.'
			);
		} catch (e) {
			return err(e);
		}
	}

	/**
	 * Resets address indexes back to the app's default/original state.
	 * @returns {void}
	 */
	public async resetAddressIndexes(): Promise<void> {
		const defaultWalletShape = getDefaultWalletData();
		this._data.addressIndex = defaultWalletShape.addressIndex;
		this._data.changeAddressIndex = defaultWalletShape.changeAddressIndex;
		this._data.lastUsedAddressIndex = defaultWalletShape.lastUsedAddressIndex;
		this._data.lastUsedChangeAddressIndex =
			defaultWalletShape.lastUsedChangeAddressIndex;
		await Promise.all([
			this.saveWalletData('addressIndex', this._data.addressIndex),
			this.saveWalletData('changeAddressIndex', this._data.changeAddressIndex),
			this.saveWalletData(
				'lastUsedAddressIndex',
				this._data.lastUsedAddressIndex
			),
			this.saveWalletData(
				'lastUsedChangeAddressIndex',
				this._data.lastUsedChangeAddressIndex
			)
		]);
	}

	/**
	 * Generate a new receive address for the provided addresstype up to the set gap limit.
	 * @async
	 * @param {EAddressType} addressType
	 * @param {boolean} [overrideGapLimit] WARNING: Only set to true if you understand what you're doing. This can result in other wallets not seeing your funds as this will override the previously set/standard gap limit.
	 * @param {IKeyDerivationPath} keyDerivationPath
	 * @returns {Promise<Result<IAddress>>}
	 */
	public async generateNewReceiveAddress({
		addressType = this.addressType,
		overrideGapLimit = false, // WARNING: Only set to true if you understand what you're doing. This can result in other wallets not seeing your funds as this will override the previously set/standard gap limit.
		keyDerivationPath
	}: {
		addressType?: EAddressType;
		overrideGapLimit?: boolean; // WARNING: Only set to true if you understand what you're doing. This can result in other wallets not seeing your funds as this will override the previously set/standard gap limit.
		keyDerivationPath?: IKeyDerivationPath;
	} = {}): Promise<Result<IAddress>> {
		try {
			const network = this._network;
			const currentWallet = this._data;

			const getAddressGapResponse = this.getAddressGap({
				addressType
			});
			if (getAddressGapResponse.isErr()) {
				return err(getAddressGapResponse.error);
			}
			const { addressDelta } = getAddressGapResponse.value;

			// If the address delta exceeds the default gap limit, only return the current address index.
			if (
				addressDelta >= this.gapLimitOptions.lookBehind &&
				!overrideGapLimit
			) {
				return this.savedReceiveAddress(addressType);
			}

			const { path } = addressTypes[addressType];
			if (!keyDerivationPath) {
				const keyDerivationPathResponse = getKeyDerivationPathObject({
					network,
					path
				});
				if (keyDerivationPathResponse.isErr()) {
					return err(keyDerivationPathResponse.error);
				}
				keyDerivationPath = keyDerivationPathResponse.value;
				keyDerivationPath.account = this._account;
			}
			const addresses: IAddresses = currentWallet.addresses[addressType];
			const currentAddressIndex: number =
				currentWallet.addressIndex[addressType].index;
			const nextAddressIndex = Object.values(addresses).find((address) => {
				return address.index === currentAddressIndex + 1;
			});

			// Check if the next address index already exists or if it needs to be generated.
			if (nextAddressIndex) {
				return this.issueReceiveAddress(addressType, nextAddressIndex);
			}

			// We need to generate, save and return the new address.
			const addAddressesRes = await this.addAddresses({
				addressAmount: 1,
				changeAddressAmount: 0,
				addressIndex: currentAddressIndex + 1,
				changeAddressIndex: 0,
				keyDerivationPath,
				addressType
			});
			if (addAddressesRes.isErr()) {
				return err(addAddressesRes.error);
			}
			const addressIndex = Object.values(
				this._data.addresses[addressType]
			).find((addr) => addr.index === currentAddressIndex + 1);

			// If for any reason we're unable to generate the new address, return error.
			if (!addressIndex) {
				return err('Unable to generate addresses at this time.');
			}
			if (overrideGapLimit) {
				this.updateGapLimit({
					lookBehind:
						addressDelta > this.gapLimitOptions.lookBehind
							? addressDelta
							: this.gapLimitOptions.lookBehind,
					lookAhead:
						addressDelta > this.gapLimitOptions.lookAhead
							? addressDelta
							: this.gapLimitOptions.lookAhead,
					lookBehindChange:
						addressDelta > this.gapLimitOptions.lookBehindChange
							? addressDelta
							: this.gapLimitOptions.lookBehindChange,
					lookAheadChange:
						addressDelta > this.gapLimitOptions.lookAheadChange
							? addressDelta
							: this.gapLimitOptions.lookAheadChange
				});
			}
			return this.issueReceiveAddress(addressType, addressIndex);
		} catch (e) {
			return err(e);
		}
	}

	// How many times the receive index has moved, and the newest of those
	// moves a successful addressIndex write is known to carry.
	private receiveIndexMoves = 0;
	private receiveIndexMovesSaved = 0;
	// The newest addressIndex write storage has taken under each storage key,
	// since the last switchNetwork began reading storage. Index writes share
	// one queue across networks, so one for another network's key can land
	// after the one this network's reload needs.
	private landedReceiveIndex: Record<string, IWalletData['addressIndex']> = {};

	/**
	 * Moves the receive index to `next` in memory. Every move to an address
	 * goes through here, the refresh's included: a move made without the
	 * count, whose write storage then refused, would be served as saved, and
	 * a restart would come back to the address before it.
	 * @private
	 * @param {EAddressType} addressType
	 * @param {IAddress} next
	 * @returns {void}
	 */
	private moveReceiveIndex(addressType: EAddressType, next: IAddress): void {
		if (next.index !== this._data.addressIndex[addressType].index) {
			this.receiveIndexMoves++;
		}
		this._data.addressIndex[addressType] = next;
	}

	/**
	 * Saves the receive index and, if storage takes the write, records the
	 * moves made so far as saved.
	 *
	 * A switch away and back while the write was out reloads the index from
	 * storage before the write lands, and that reload is what the wallet is
	 * then live on. Once the write lands, the live index is brought forward
	 * to it where it fell behind, so the next issuance advances past the
	 * address this write issued instead of giving it out again (#1746).
	 * @private
	 * @returns {Promise<Result<string>>}
	 */
	private async saveReceiveIndex(): Promise<Result<string>> {
		const moves = this.receiveIndexMoves;
		const data = this._data;
		// A copy: a later move changes the live map while this write is out,
		// and the write, and what is adopted from it, must hold what storage
		// was handed, or a refused later move could be served as saved.
		const written = { ...data.addressIndex };
		const walletDataKey = this.getWalletDataKey('addressIndex');
		const saved = await this.saveWalletDataAt(
			'addressIndex',
			walletDataKey,
			written
		);
		if (saved.isErr()) return saved;
		this.receiveIndexMovesSaved = Math.max(this.receiveIndexMovesSaved, moves);
		this.landedReceiveIndex[walletDataKey] = written;
		// Only a network switch replaces _data. A switch that read storage
		// before this write landed, but has not installed that read yet, is
		// still on the network it is leaving, and adopts the write itself.
		if (this._data !== data) this.adoptLandedReceiveIndex();
		return saved;
	}

	/**
	 * Brings the live receive index forward to the newest landed write, for
	 * each address type the live index is behind it on. A write to another
	 * network's key is left alone: switching back reads the index it stored.
	 * @private
	 * @returns {void}
	 */
	private adoptLandedReceiveIndex(): void {
		const landed =
			this.landedReceiveIndex[this.getWalletDataKey('addressIndex')];
		if (!landed) return;
		for (const addressType of Object.keys(landed) as EAddressType[]) {
			const written = landed[addressType];
			const live = this._data.addressIndex[addressType];
			if (written && (!live || live.index < written.index)) {
				this._data.addressIndex[addressType] = written;
			}
		}
	}

	/**
	 * Moves the receive index to `next` and saves it, failing if storage
	 * refuses the write. The index stays moved even then: an overlapping
	 * request may already have saved a later index, and moving back would
	 * issue that one again.
	 * @private
	 * @param {EAddressType} addressType
	 * @param {IAddress} next
	 * @returns {Promise<Result<IAddress>>}
	 */
	private async issueReceiveAddress(
		addressType: EAddressType,
		next: IAddress
	): Promise<Result<IAddress>> {
		this.moveReceiveIndex(addressType, next);
		const issued = await this.savedReceiveAddress(addressType);
		// A block no longer rescans the receive window, so the window this move
		// shifted is subscribed before the address is handed out. Not before the
		// index is read, which a concurrent issuance could move meanwhile, and
		// never while disconnected, when the client would dial a random peer.
		if (this.electrum.connectedToElectrum) await this.subscribeWindows();
		return issued;
	}

	/**
	 * The current receive address, once storage holds its index. While the
	 * write for a move is out or was refused, an issuance's or a refresh's,
	 * this saves the index again and fails if storage refuses that write too:
	 * a restart would otherwise come back to an older address and issue it a
	 * second time.
	 * @private
	 * @param {EAddressType} addressType
	 * @returns {Promise<Result<IAddress>>}
	 */
	private async savedReceiveAddress(
		addressType: EAddressType
	): Promise<Result<IAddress>> {
		const current = this._data.addressIndex[addressType];
		if (this.receiveIndexMovesSaved >= this.receiveIndexMoves) {
			return ok(current);
		}
		const saved = await this.saveReceiveIndex();
		if (saved.isErr()) {
			return err(
				saved.error.code,
				`Failed to persist the receive address index: ${saved.error.message}`,
				saved.error
			);
		}
		return ok(current);
	}

	/**
	 * Returns how far the current receive and change indexes are past the
	 * last used ones, from the stored indexes. This is the current gap, which
	 * generateNewReceiveAddress holds within gapLimitOptions.
	 * @param {EAddressType} [addressType]
	 * @returns {Result<{ addressDelta: number; changeAddressDelta: number }>}
	 */
	public getAddressGap({
		addressType = this.addressType
	}: {
		addressType?: EAddressType;
	}): Result<{ addressDelta: number; changeAddressDelta: number }> {
		try {
			const currentWallet = this._data;
			const addressIndex = currentWallet.addressIndex[addressType].index;
			const lastUsedAddressIndex =
				currentWallet.lastUsedAddressIndex[addressType].index;
			const changeAddressIndex =
				currentWallet.changeAddressIndex[addressType].index;
			const lastUsedChangeAddressIndex =
				currentWallet.lastUsedChangeAddressIndex[addressType].index;
			const addressDelta = Math.abs(
				addressIndex - (lastUsedAddressIndex > 0 ? lastUsedAddressIndex : 0)
			);
			const changeAddressDelta = Math.abs(
				changeAddressIndex -
					(lastUsedChangeAddressIndex > 0 ? lastUsedChangeAddressIndex : 0)
			);

			return ok({ addressDelta, changeAddressDelta });
		} catch (e) {
			return err(e);
		}
	}

	/**
	 * Scans Electrum for the wallet's UTXOs, and saves the set and balance.
	 * listUtxos reads what the last scan saved. Dust and coinbase outputs the
	 * next block cannot spend yet are left out of both (see
	 * listImmatureUtxos).
	 * @param {EScanningStrategy} [scanningStrategy]
	 * @param {number} addressIndex
	 * @param {number} changeAddressIndex
	 * @param {EAddressType[]} [addressTypesToCheck]
	 * @param {IAddresses} [additionalScriptHashes] Listed besides the
	 * addresses the strategy picks.
	 * @returns {Promise<Result<IGetUtxosResponse>>} The pair the scan applied
	 * to memory, or, when a newer scan already landed, memory's pair as it
	 * stands, applied and written by that scan instead. Err, with nothing
	 * applied, when the wallet switched networks while the query was out, or
	 * when Electrum did not return the tip or the transaction of a coin young
	 * enough to be an immature coinbase. A write that storage refuses is
	 * logged, not returned: the scan itself succeeded.
	 */
	public async refreshUtxos({
		scanningStrategy = EScanningStrategy.gapLimit,
		addressIndex,
		changeAddressIndex,
		addressTypesToCheck,
		additionalAddresses = [],
		additionalScriptHashes
	}: {
		scanningStrategy?: EScanningStrategy;
		addressIndex?: number;
		changeAddressIndex?: number;
		addressTypesToCheck?: EAddressType[];
		additionalAddresses?: string[];
		additionalScriptHashes?: IAddresses;
	}): Promise<Result<IGetUtxosResponse>> {
		const checkRes = await this.checkElectrumConnection();
		if (checkRes.isErr()) return err(checkRes.error);
		// Read before the query so a broadcast landing while it is in flight is
		// known to be newer than the answer it returns.
		const spendMark = this._spendSeq;
		// The mark comes out of the array it went into. switchNetwork replaces
		// the array, so a scan from before the switch would otherwise find a
		// later scan's equal mark in the new array and take that one out
		// (#1635).
		const scanMarks = this._scanMarks;
		scanMarks.push(spendMark);
		const scanSeq = ++this._scanSeq;
		// switchNetwork replaces the Electrum instance and restarts the scan
		// numbers, so an answer from the one this query went to is another
		// network's coins and its number means nothing to the new count.
		const electrum = this.electrum;
		// The set does not hold these, so nothing else keeps their addresses in
		// the scan once the strategy's window has moved past them. A gone coin
		// that a scan lists again is back in the set, and no longer gone.
		const heldBack: IAddresses = {};
		for (const { index, path, address, scriptHash, publicKey } of this
			._immatureUtxos) {
			heldBack[scriptHash] = { index, path, address, scriptHash, publicKey };
		}
		for (const address of this._goneCoins.values()) {
			heldBack[address.scriptHash] = address;
		}
		// The held-back list is memory only, and a stored record names just one
		// of the addresses its transaction paid. So until a scan has applied
		// since the wallet loaded, a stored coinbase makes the scan list every
		// address.
		const strategy =
			!this._appliedScanSeq &&
			Object.values(this._data.transactions).some(
				(record) => record.vin?.some((input) => 'coinbase' in input)
			)
				? EScanningStrategy.all
				: scanningStrategy;
		let getUtxosRes: Result<IGetUtxosResponse>;
		let coinbases: Result<Set<string>> = ok(new Set());
		try {
			getUtxosRes = await electrum.getUtxos({
				scanningStrategy: strategy,
				addressIndex,
				changeAddressIndex,
				addressTypesToCheck,
				additionalAddresses,
				additionalScriptHashes: { ...heldBack, ...additionalScriptHashes }
			});
			if (getUtxosRes.isOk()) {
				coinbases = await this.findImmatureCoinbases(
					electrum,
					getUtxosRes.value?.utxos ?? []
				);
			}
		} finally {
			const at = scanMarks.indexOf(spendMark);
			if (at !== -1) scanMarks.splice(at, 1);
		}
		if (getUtxosRes.isErr()) {
			return err(getUtxosRes.error);
		}
		if (this.electrum !== electrum) {
			return err('The wallet switched networks while the UTXO scan ran.');
		}
		if (coinbases.isErr()) {
			return err(coinbases.error);
		}
		if (scanSeq < this._appliedScanSeq) {
			return ok({ utxos: this._data.utxos, balance: this._data.balance });
		}
		this._appliedScanSeq = scanSeq;
		const scanned = this.settleSpentOutpoints(
			getUtxosRes.value?.utxos ?? [],
			spendMark
		);
		const kept = removeDustUtxos(scanned.utxos);
		const immatureTxids = coinbases.value;
		const immature = kept.filter((utxo) => immatureTxids.has(utxo.tx_hash));
		const utxos = immature.length
			? kept.filter((utxo) => !immatureTxids.has(utxo.tx_hash))
			: kept;
		// No send path can select a coin the set leaves out, so the balance does
		// not count it either.
		const droppedValue =
			scanned.utxos.reduce((sum, utxo) => sum + utxo.value, 0) -
			utxos.reduce((sum, utxo) => sum + utxo.value, 0);
		const balance =
			(getUtxosRes.value?.balance ?? 0) - scanned.spentValue - droppedValue;
		this.noteGoneCoins(
			[...this._data.utxos, ...this._immatureUtxos],
			[...utxos, ...immature]
		);
		this._data.utxos = utxos;
		this._data.balance = balance;
		this._immatureUtxos = immature;
		// A refused write is logged and left to the next scan, which writes both
		// again and which the next block now owes. An Err here would stop
		// refreshWallet before updateTransactions and subscribeToAddresses, and
		// deposits would go unseen.
		if ((await this.saveUtxoState()).isErr()) this._refreshFailed = true;
		return ok({ utxos, balance });
	}

	/**
	 * Returns the UTXOs the last scan saved, without asking Electrum.
	 * @returns {IUtxo[]}
	 */
	listUtxos(): IUtxo[] {
		return this._data.utxos;
	}

	/**
	 * Returns the coinbase outputs the last scan left out of listUtxos and the
	 * balance because they have not matured: a transaction in the next block
	 * cannot spend them yet. Each one is listed again once a later scan finds
	 * it mature. Memory only, so empty until the first scan after a restart.
	 * @returns {IUtxo[]}
	 */
	listImmatureUtxos(): IUtxo[] {
		return this._immatureUtxos;
	}

	/**
	 * The txids among `utxos` of coinbase transactions whose outputs the block
	 * after the tip cannot spend. Electrum lists a coinbase output like any
	 * other coin, so for each coin young enough to be one, the inputs of its
	 * transaction are read from the stored history, or looked up when the
	 * history has no record of them.
	 * @param {Electrum} electrum The instance the scan went to.
	 * @param {IUtxo[]} utxos
	 * @returns {Promise<Result<Set<string>>>} Err when the tip or a
	 * transaction it needed was not returned.
	 */
	private async findImmatureCoinbases(
		electrum: Electrum,
		utxos: IUtxo[]
	): Promise<Result<Set<string>>> {
		const confirmed = utxos.filter((utxo) => utxo.height > 0);
		if (!confirmed.length) return ok(new Set());
		// A first scan can finish before the header subscription its connect
		// started has answered. This one waits behind it.
		if (!this._data.header?.height) await electrum.subscribeToHeader();
		const tip = this._data.header?.height ?? 0;
		if (!tip) {
			return err('Unable to get the tip to check coinbase outputs against.');
		}
		const young = new Set(
			confirmed
				.filter((utxo) => !coinbaseSpendable(utxo.height, tip))
				.map((utxo) => utxo.tx_hash)
		);
		for (const txid of this._coinbaseTxids.keys()) {
			if (!young.has(txid)) this._coinbaseTxids.delete(txid);
		}
		for (const txid of young) {
			const vin = this._data.transactions[txid]?.vin;
			if (!this._coinbaseTxids.has(txid) && vin?.length) {
				this._coinbaseTxids.set(
					txid,
					vin.some((input) => 'coinbase' in input)
				);
			}
		}
		const unknown = [...young].filter((txid) => !this._coinbaseTxids.has(txid));
		if (unknown.length) {
			const scriptHashes = new Map(
				confirmed.map((utxo) => [utxo.tx_hash, utxo.scriptHash])
			);
			const res = await electrum.getTransactions({
				txHashes: unknown.map((tx_hash) => ({
					tx_hash,
					scriptHash: scriptHashes.get(tx_hash)
				}))
			});
			if (res.isErr()) return err(res.error);
			for (const { result } of res.value.data) {
				if (!young.has(result?.txid) || !Array.isArray(result.vin)) continue;
				this._coinbaseTxids.set(
					result.txid,
					result.vin.some((vin) => 'coinbase' in vin)
				);
			}
			const missing = unknown.filter((txid) => !this._coinbaseTxids.has(txid));
			if (missing.length) {
				return err(
					`Unable to look up ${missing.length} transaction(s) to check for immature coinbase outputs.`
				);
			}
		}
		return ok(
			new Set([...young].filter((txid) => this._coinbaseTxids.get(txid)))
		);
	}

	/**
	 * Drops the coins a just-broadcast transaction spends from the local UTXO
	 * set and records their outpoints, so a scan that predates the broadcast
	 * cannot put them back. Called for every broadcast: inputs that are not
	 * this wallet's coins match nothing.
	 *
	 * A write of the new set that storage refuses is logged, not returned. The
	 * removal happened and stands, since the coins are spent whatever storage
	 * says, and a retry of this call would find nothing left to remove. The
	 * scan the spend triggers through the wallet's own scripthash
	 * subscription writes the pair again.
	 * @param {string} rawTx The transaction that was broadcast, as hex.
	 * @returns {Promise<Result<IUtxo[]>>} The coins removed from the set, or
	 * Err when the hex does not parse (nothing removed).
	 */
	public async removeSpentUtxos(rawTx: string): Promise<Result<IUtxo[]>> {
		let outpoints: string[];
		try {
			outpoints = bitcoin.Transaction.fromHex(rawTx).ins.map((input) => {
				// An input carries the txid in internal byte order; tx_hash is the
				// display order listUtxos reports.
				const txid = Buffer.from(input.hash).reverse().toString('hex');
				return `${txid}:${input.index}`;
			});
		} catch (e) {
			return err(e);
		}
		const mark = ++this._spendSeq;
		const spent = new Set(outpoints);
		spent.forEach((outpoint) => this._spentOutpoints.set(outpoint, mark));
		const removed = this._data.utxos.filter((utxo) =>
			spent.has(`${utxo.tx_hash}:${utxo.tx_pos}`)
		);
		if (!removed.length) return ok([]);
		this.noteGoneCoins(removed, []);
		this._data.utxos = this._data.utxos.filter(
			(utxo) => !spent.has(`${utxo.tx_hash}:${utxo.tx_pos}`)
		);
		this._data.balance = Math.max(
			0,
			this._data.balance - removed.reduce((sum, utxo) => sum + utxo.value, 0)
		);
		await this.saveUtxoState();
		return ok(removed);
	}

	/**
	 * Filters a scan's coins against the outpoints removeSpentUtxos recorded.
	 * @param {IUtxo[]} scanned
	 * @param {number} spendMark The spend counter as it stood when the scan
	 * was issued.
	 * @returns {{ utxos: IUtxo[]; spentValue: number }} The coins to keep, and
	 * the value of those the scan was too old to know about.
	 */
	private settleSpentOutpoints(
		scanned: IUtxo[],
		spendMark: number
	): { utxos: IUtxo[]; spentValue: number } {
		let spentValue = 0;
		const utxos = this._spentOutpoints.size
			? scanned.filter((utxo) => {
					const mark = this._spentOutpoints.get(
						`${utxo.tx_hash}:${utxo.tx_pos}`
					);
					if (mark === undefined || mark <= spendMark) return true;
					spentValue += utxo.value;
					return false;
			  })
			: scanned;
		// Whatever this scan is newer than, it has settled: the coin is gone
		// from the server's view, or the scan reports it and is believed. The
		// second half matters, because a broadcast that never propagated must
		// not hide a live coin for the life of the wallet. A scan still in
		// flight that predates this one holds the record open, since it is the
		// one whose stale answer would otherwise bring the coin back.
		const settled = Math.min(spendMark, ...this._scanMarks);
		for (const [outpoint, mark] of this._spentOutpoints) {
			if (mark <= settled) this._spentOutpoints.delete(outpoint);
		}
		return { utxos, spentValue };
	}

	/**
	 * Records in _goneCoins the coins of `before` that `after` does not hold,
	 * and drops the entries of coins it holds again.
	 * @param {IUtxo[]} before
	 * @param {IUtxo[]} after
	 */
	private noteGoneCoins(before: IUtxo[], after: IUtxo[]): void {
		const held = new Set(after.map((utxo) => `${utxo.tx_hash}:${utxo.tx_pos}`));
		for (const outpoint of this._goneCoins.keys()) {
			if (held.has(outpoint)) this._goneCoins.delete(outpoint);
		}
		for (const utxo of before) {
			const outpoint = `${utxo.tx_hash}:${utxo.tx_pos}`;
			if (held.has(outpoint)) continue;
			const { index, path, address, scriptHash, publicKey } = utxo;
			this._goneCoins.set(outpoint, {
				index,
				path,
				address,
				scriptHash,
				publicKey
			});
		}
	}

	/**
	 * Drops the _goneCoins entries a history lookup settled: a transaction
	 * its address's history lists spends the coin and is stored, or is about
	 * to be from `fresh`, or the history no longer lists the transaction that
	 * made the coin. An entry replaced since the lookup went out, or whose
	 * address the server did not answer, waits for the next lookup.
	 * @param {Map<string, IAddress>} gone The entries as the lookup went out.
	 * @param {Map<string, TTxResult[]>} answered The lookup's answers, by
	 * script hash.
	 * @param {IFormattedTransactions} fresh
	 */
	private settleGoneCoins(
		gone: Map<string, IAddress>,
		answered: Map<string, TTxResult[]>,
		fresh: IFormattedTransactions
	): void {
		for (const [outpoint, address] of gone) {
			if (this._goneCoins.get(outpoint) !== address) continue;
			const listed = answered.get(address.scriptHash);
			if (!listed) continue;
			const funding = outpoint.slice(0, outpoint.lastIndexOf(':'));
			const settled =
				!listed.some(({ tx_hash }) => tx_hash === funding) ||
				listed.some(
					({ tx_hash }) =>
						(fresh[tx_hash] ?? this._data.transactions[tx_hash])?.vin?.some(
							(vin) => 'txid' in vin && `${vin.txid}:${vin.vout}` === outpoint
						)
				);
			if (settled) this._goneCoins.delete(outpoint);
		}
	}

	/**
	 * Writes the UTXO set, then the balance, as one pair read from memory at
	 * the call. They are separate storage keys and cannot be written
	 * atomically, so the balance is written only once the set has landed. A
	 * refused set write then leaves both keys as they were, instead of the old
	 * set beside the new balance (#812). A refused balance write leaves the
	 * new set beside the old balance, and so does a stop() between the two
	 * writes: it drops the balance write without a log, as it drops every
	 * write after it. Either way this is display consistency, not selection
	 * safety: coin selection reads the set, never the balance. Memory keeps
	 * the new state regardless, and the next applied scan writes both again.
	 * @returns {Promise<Result<string>>} Err naming the refused write, which
	 * has already been logged.
	 */
	private async saveUtxoState(): Promise<Result<string>> {
		// Read before the first await: a scan landing while the set write is
		// queued replaces memory, and pairing this set with that scan's balance
		// would split the stored pair if the scan's own set write were refused.
		// The balance key too: a switchNetwork landing there would otherwise
		// file this network's balance under the next network's key.
		const { utxos, balance } = this._data;
		const balanceKey = this.getWalletDataKey('balance');
		const set = await this.saveWalletData('utxos', utxos);
		const saved = set.isErr()
			? set
			: await this.saveWalletDataAt('balance', balanceKey, balance);
		if (saved.isErr()) {
			const refused = set.isErr() ? 'UTXO set' : "UTXO set's balance";
			const message = `Failed to persist the ${refused}: ${saved.error.message}`;
			this.logger.error(message);
			return err(message);
		}
		return ok('UTXO set saved.');
	}

	/**
	 * Returns true when the given outpoint is currently frozen (blacklisted).
	 * @param {IOutpoint} outpoint
	 * @returns {boolean}
	 */
	public isUtxoFrozen(outpoint: IOutpoint): boolean;
	/**
	 * @deprecated Pass an {@link IOutpoint}, `{ txid, vout }`. Removed in the
	 * next major release.
	 */
	public isUtxoFrozen(txid: string, index: number): boolean;
	public isUtxoFrozen(outpoint: IOutpoint | string, index?: number): boolean {
		return this._coinControl.isUtxoFrozen(outpoint, index);
	}

	/**
	 * Freezes a wallet UTXO: it is excluded from every wallet-driven coin
	 * selection path (send/sendMany/sendMax/consolidate/buildPsbt) until
	 * unfrozen, while still counting toward getBalance(). Persists through
	 * the existing blacklistedUtxos wallet data. Matching is by outpoint
	 * (txid + index) so confirmation height changes cannot unfreeze it.
	 *
	 * A freeze that storage refuses is rolled back and reported as an error:
	 * callers that reserve a coin for an in-flight funding need to know the
	 * reservation would not survive a restart.
	 * @param {IOutpoint} params The coin. The deprecated `{ txid, index }`
	 * form is still read.
	 * @returns {Promise<Result<string>>}
	 */
	public freezeUtxo(
		params: (IOutpoint | IIndexedOutpoint) & {
			/** Optional origin marker (e.g. 'funding-pledge') persisted with the
			 *  entry so automated freezers can recognize, and recover, their own
			 *  freezes after a restart without touching user-frozen coins. */
			tag?: string;
		}
	): Promise<Result<string>> {
		return this._coinControl.freezeUtxo(params);
	}

	/**
	 * freezeUtxo that also reports whether this call added the blacklist
	 * entry. The answer is decided under the blacklist lock, so a freeze queued
	 * ahead of this one reports created: false even when the coin was unfrozen
	 * at the time of the call. A caller that later unfreezes only what it
	 * created needs this, since unfreezeUtxo lifts every freeze on the outpoint.
	 *
	 * An untagged call on a coin an automated freezer tagged takes that freeze
	 * over: the tag is cleared and created is true, because the freeze is now
	 * the caller's and the tagged owner must not lift it.
	 * @param {IOutpoint} params The coin, as freezeUtxo takes it.
	 * @returns {Promise<Result<{ created: boolean }>>}
	 */
	public freezeUtxoIfUnfrozen(
		params: (IOutpoint | IIndexedOutpoint) & { tag?: string }
	): Promise<Result<{ created: boolean }>> {
		return this._coinControl.freezeUtxoIfUnfrozen(params);
	}

	/**
	 * Unfreezes a previously frozen UTXO, making it spendable again. Like
	 * freezeUtxo, a write storage refuses is rolled back and reported: the
	 * persisted blacklist still holds the coin, so a restart re-freezes it.
	 * @param {IOutpoint} params The coin. The deprecated `{ txid, index }`
	 * form is still read.
	 * @returns {Promise<Result<string>>}
	 */
	public unfreezeUtxo(
		params: IOutpoint | IIndexedOutpoint
	): Promise<Result<string>> {
		return this._coinControl.unfreezeUtxo(params);
	}

	/**
	 * unfreezeUtxo for an automated freezer: lifts the freeze only while every
	 * entry on the outpoint still carries tag, and reports unfrozen: false when
	 * one does not. An outpoint with no entry reports unfrozen: true, since
	 * nothing is left to lift. The check runs under the blacklist lock, so a
	 * freeze that took the entry over, or one whose write then rolls back, has
	 * settled before it is read. An error is a refused write: the entry stands.
	 * @param {IOutpoint} params The coin, as unfreezeUtxo takes it.
	 * @param {string} params.tag
	 * @returns {Promise<Result<{ unfrozen: boolean }>>}
	 */
	public unfreezeUtxoIfTagged(
		params: (IOutpoint | IIndexedOutpoint) & { tag: string }
	): Promise<Result<{ unfrozen: boolean }>> {
		return this._coinControl.unfreezeUtxoIfTagged(params);
	}

	/**
	 * Returns the frozen (blacklisted) UTXO entries. Entries are kept even
	 * when the underlying outpoint has been spent or is not currently in the
	 * UTXO set; matching against live UTXOs is by txid + index.
	 * @returns {IUtxo[]}
	 */
	public listFrozenUtxos(): IUtxo[] {
		return this._coinControl.listFrozenUtxos();
	}

	/**
	 * Splits the stored balance into spendable and frozen portions.
	 * getBalance() keeps returning the total.
	 * @returns {IBalanceBreakdown}
	 */
	public getBalanceBreakdown(): IBalanceBreakdown {
		return this._coinControl.getBalanceBreakdown();
	}

	/**
	 * Sets (or clears, when label is empty) a user label for an address.
	 * Stored in its own addressLabels map; the pre-existing
	 * IAddressData.label field (the address-type name) is untouched.
	 * @param {string} address
	 * @param {string} label
	 * @returns {Promise<Result<string>>}
	 */
	public async setAddressLabel(
		address: string,
		label: string
	): Promise<Result<string>> {
		if (!address || !this.validateAddress(address)) {
			return err(`Invalid ${this._network} address: ${address}`);
		}
		if (typeof label !== 'string') {
			return err('label must be a string.');
		}
		if (label.length > 255) {
			return err('label must be 255 characters or fewer.');
		}
		if (label === '') {
			delete this._data.addressLabels[address];
		} else {
			this._data.addressLabels[address] = label;
		}
		const saved = await this.saveWalletData(
			'addressLabels',
			this._data.addressLabels
		);
		if (saved.isErr()) return err(saved.error);
		return ok(label === '' ? 'Label removed.' : 'Label saved.');
	}

	/**
	 * Returns the user label for an address, if any.
	 * @param {string} address
	 * @returns {string | undefined}
	 */
	public getAddressLabel(address: string): string | undefined {
		return this._data.addressLabels[address];
	}

	/**
	 * Returns all user address labels keyed by address.
	 * @returns {TAddressLabels}
	 */
	public listAddressLabels(): TAddressLabels {
		return { ...this._data.addressLabels };
	}

	/**
	 * Exports BIP 380 output descriptors (with checksums) for this wallet.
	 * Full wallets export all four address types with key origin info
	 * ([fingerprint/purpose'/coin'/account']). Watch-only wallets and
	 * external multisig cosigners include a full key origin when a
	 * masterFingerprint + originPath were supplied at creation; otherwise
	 * origins are omitted (watch-only) or fingerprint-only (cosigners),
	 * since a true origin cannot be derived from an xpub alone.
	 * NO PRIVATE KEYS are ever included.
	 * @returns {Result<IExportDescriptorsResponse>}
	 */
	public exportDescriptors(): Result<IExportDescriptorsResponse> {
		try {
			const fingerprint = this.getMasterFingerprint().toString('hex');
			const descriptors: IExportedDescriptor[] = [];
			const wrap = (addressType: EAddressType, keyExpr: string): string => {
				switch (addressType) {
					case EAddressType.p2pkh:
						return `pkh(${keyExpr})`;
					case EAddressType.p2sh:
						return `sh(wpkh(${keyExpr}))`;
					case EAddressType.p2wpkh:
						return `wpkh(${keyExpr})`;
					case EAddressType.p2tr:
						return `tr(${keyExpr})`;
					case EAddressType.p2wsh:
						// Multisig descriptors are assembled in the multisig branch
						// below; p2wsh is filtered out of the single-sig loop.
						return `wsh(${keyExpr})`;
				}
			};
			if (this._multisig) {
				// wsh(sortedmulti(k, key1, key2, ...)): our key carries the full
				// origin (master fingerprint + BIP 48 path); cosigners known only
				// as xpubs carry a fingerprint-only origin (the account key's
				// parent fingerprint, the watch-only single-sig convention).
				const coinType = this._network === Network.bitcoin ? '0' : '1';
				const keyExpr = (chain: 0 | 1): string => {
					const keys = this._multisig!.cosigners.map((cosigner) => {
						const xpub = this._toStandardBase58(cosigner.node);
						let origin: string;
						if (cosigner.isOurs && this._root) {
							origin = `[${fingerprint}/48h/${coinType}h/${this._account}h/2h]`;
						} else if (cosigner.keyOrigin?.path) {
							// BIP 380 key origin: the cosigner's own master fingerprint
							// followed by the full path from that master to the xpub.
							const fp = cosigner.keyOrigin.fingerprint.toString('hex');
							const originPath = cosigner.keyOrigin.path.replace(/'/g, 'h');
							origin = `[${fp}/${originPath}]`;
						} else {
							const parentFp = Buffer.alloc(4);
							parentFp.writeUInt32BE(cosigner.node.parentFingerprint ?? 0, 0);
							origin = `[${parentFp.toString('hex')}]`;
						}
						return `${origin}${xpub}/${chain}/*`;
					});
					return `sortedmulti(${this._multisig!.threshold},${keys.join(',')})`;
				};
				descriptors.push({
					addressType: EAddressType.p2wsh,
					external: appendDescriptorChecksum(`wsh(${keyExpr(0)})`),
					internal: appendDescriptorChecksum(`wsh(${keyExpr(1)})`)
				});
			} else if (this.isWatchOnly) {
				if (!this._accountNode) {
					return err('Watch-only account node is unavailable.');
				}
				const xpub = this._toStandardBase58(this._accountNode);
				// With a supplied key origin the descriptor carries the full
				// BIP 380 origin; without one it stays origin-less as before.
				const origin = this._keyOrigin?.path
					? `[${this._keyOrigin.fingerprint.toString(
							'hex'
					  )}/${this._keyOrigin.path.replace(/'/g, 'h')}]`
					: '';
				descriptors.push({
					addressType: this.addressType,
					external: appendDescriptorChecksum(
						wrap(this.addressType, `${origin}${xpub}/0/*`)
					),
					internal: appendDescriptorChecksum(
						wrap(this.addressType, `${origin}${xpub}/1/*`)
					)
				});
			} else {
				if (!this._root) return err('Wallet root is unavailable.');
				const coinType = this._network === Network.bitcoin ? '0' : '1';
				// p2wsh is multisig-only and has no single-key descriptor.
				const singleSigTypes = Object.values(EAddressType).filter(
					(type) => type !== EAddressType.p2wsh
				);
				for (const addressType of singleSigTypes) {
					const pathRes = getKeyDerivationPathObject({
						path: addressTypes[addressType].path,
						network: this._network
					});
					if (pathRes.isErr()) return err(pathRes.error);
					const purpose = pathRes.value.purpose;
					const accountPath = `m/${purpose}'/${coinType}'/${this._account}'`;
					// neutered(): the exported node carries public material only.
					const accountXpub = this._toStandardBase58(
						this._root.derivePath(accountPath).neutered()
					);
					const origin = `[${fingerprint}/${purpose}h/${coinType}h/${this._account}h]`;
					descriptors.push({
						addressType,
						external: appendDescriptorChecksum(
							wrap(addressType, `${origin}${accountXpub}/0/*`)
						),
						internal: appendDescriptorChecksum(
							wrap(addressType, `${origin}${accountXpub}/1/*`)
						)
					});
				}
			}
			const birthdayHeight = this.birthdayHeight;
			return ok({
				fingerprint,
				network: this._network,
				account: Number(this._account),
				...(birthdayHeight > 0 ? { birthdayHeight } : {}),
				watchOnly: this.isWatchOnly,
				descriptors
			});
		} catch (e) {
			return err(e);
		}
	}

	/**
	 * Re-encodes a public BIP32 node with the network's standard version
	 * bytes (xpub/tpub). Watch-only account nodes parsed from SLIP-132
	 * encodings (ypub/zpub/upub/vpub) otherwise serialize with their
	 * non-standard prefix, which descriptor parsers reject.
	 * @param {BIP32Interface} node
	 * @returns {string}
	 * @private
	 */
	private _toStandardBase58(node: BIP32Interface): string {
		const standard = this.getBitcoinNetwork(this._network);
		if (node.network?.bip32?.public === standard.bip32.public) {
			return node.toBase58();
		}
		// Property-descriptor clone: swaps only the version bytes used by
		// toBase58 while preserving depth/parentFingerprint/index metadata.
		const clone = Object.create(
			Object.getPrototypeOf(node),
			Object.getOwnPropertyDescriptors(node)
		) as BIP32Interface;
		(clone as { network: BitcoinJsNetwork }).network = standard;
		return clone.toBase58();
	}

	// The newest write queued for each key. Each write waits for the one
	// queued before it, so this one settles only after all of them, and it
	// never rejects.
	private savingOperations: Record<string, Promise<Result<string>>> = {};

	// What each write queued for a key will store, oldest first, while it
	// still waits for the one ahead of it.
	private waitingWrites: Record<
		string,
		{ walletDataKey: TWalletStorageKey; write: TWalletWrite }[]
	> = {};

	// Refused writes of the transaction map, by storage key, until the next
	// write of that map carries them. An adapter that takes changes is never
	// handed the whole map again, so a change it refused would otherwise
	// never reach it. switchNetwork drops them along with the data they came
	// from: switching back reads that data from storage again.
	private refusedTransactionWrites: Map<TWalletStorageKey, TWalletWrite> =
		new Map();

	/**
	 * Saves the wallet data object to storage if able.
	 *
	 * A storage adapter reports failure two ways: a rejected promise, or a
	 * resolved Err result (what TSetData is declared to return, and what
	 * createWalletStorage produces). Both are errors here, so a caller that
	 * cannot proceed without a durable write (freezeUtxo) can tell.
	 *
	 * A wallet configured without a setData is not a failure: it never had
	 * persistence to lose.
	 *
	 * Writes to one key reach storage one at a time, in the order they were
	 * issued, so an adapter that completes writes out of order still ends up
	 * holding the last value written. A write still waiting its turn takes any
	 * newer value for its storage key rather than have a second write queue
	 * behind it, and every caller that shares it gets its result.
	 *
	 * Never rejects: an adapter that throws, before or after returning its
	 * promise, answers Err, and so does a write stop() dropped while it waited
	 * its turn (#946).
	 * @async
	 * @param {TWalletDataKeys} key
	 * @param {IWalletData[K]} data
	 * @returns {Promise<Result<string>>}
	 */
	public async saveWalletData<K extends keyof IWalletData>(
		key: TWalletDataKeys,
		data: IWalletData[K]
	): Promise<Result<string>> {
		// Fixed now, not when the write's turn comes: switchNetwork moves the
		// wallet to another network while a write may still be waiting, and
		// that write carries the old network's data.
		return this.saveWalletDataAt(key, this.getWalletDataKey(key), data);
	}

	/**
	 * saveWalletData under a storage key the caller fixed earlier, for data
	 * read before an await that a switchNetwork could land in.
	 * @private
	 * @param {TWalletDataKeys} key
	 * @param {string} walletDataKey The storage key, from getWalletDataKey.
	 * @param {IWalletData[K]} data
	 * @returns {Promise<Result<string>>}
	 */
	private async saveWalletDataAt<K extends keyof IWalletData>(
		key: TWalletDataKeys,
		walletDataKey: TWalletStorageKey,
		data: IWalletData[K]
	): Promise<Result<string>> {
		return this.queueWrite(key, walletDataKey, { data });
	}

	/**
	 * Saves the records of the given transactions. On an adapter that takes
	 * changes only those records are written, and a txid the map no longer
	 * holds is written as deleted. Otherwise the whole map is.
	 * @private
	 * @param {Iterable<string>} txids
	 * @returns {Promise<Result<string>>}
	 */
	private async saveTransactions(
		txids: Iterable<string>
	): Promise<Result<string>> {
		const transactions = this._data.transactions;
		if (!this._setTransactionChanges) {
			return this.saveWalletData('transactions', transactions);
		}
		const changes: TTransactionChanges = { set: {}, deleted: [] };
		for (const txid of new Set(txids)) {
			const record = transactions[txid];
			if (record) changes.set[txid] = record;
			else changes.deleted.push(txid);
		}
		return this.queueWrite(
			'transactions',
			this.getWalletDataKey('transactions'),
			{ changes }
		);
	}

	/**
	 * The queue behind saveWalletData and saveTransactions.
	 * @private
	 * @param {TWalletDataKeys} key
	 * @param {string} walletDataKey The storage key, from getWalletDataKey.
	 * @param {TWalletWrite} write
	 * @returns {Promise<Result<string>>}
	 */
	private async queueWrite(
		key: TWalletDataKeys,
		walletDataKey: TWalletStorageKey,
		write: TWalletWrite
	): Promise<Result<string>> {
		if (!this._setData) return ok('No setData method has been provided');
		const refused =
			key === 'transactions'
				? this.refusedTransactionWrites.get(walletDataKey)
				: undefined;
		if (refused) {
			this.refusedTransactionWrites.delete(walletDataKey);
			write = mergeWrites(refused, write);
		}
		const queued = this.waitingWrites[key];
		const waiting = queued?.[queued.length - 1];
		let operation: Promise<Result<string>>;
		if (waiting?.walletDataKey === walletDataKey) {
			// The newest queued write has not started, so it can carry this
			// value. A write to another network's key cannot, and queues below.
			waiting.write = mergeWrites(waiting.write, write);
			operation = this.savingOperations[key];
		} else if (key in this.savingOperations) {
			const next = { walletDataKey, write };
			(this.waitingWrites[key] ??= []).push(next);
			operation = this.savingOperations[key].then(() => {
				// Writes start in the order they queued, so this one is first.
				this.waitingWrites[key].shift();
				if (!this.waitingWrites[key].length) delete this.waitingWrites[key];
				return this.writeWalletData(key, next.walletDataKey, next.write);
			});
			this.savingOperations[key] = operation;
		} else {
			// With nothing queued for the key the write is issued in this same
			// tick, so a stop() that follows the call cannot get in ahead of it.
			operation = this.writeWalletData(key, walletDataKey, write);
			this.savingOperations[key] = operation;
		}
		const saved = await operation;
		// A newer write that queued behind this one owns the entry now.
		if (this.savingOperations[key] === operation) {
			delete this.savingOperations[key];
		}
		return saved;
	}

	/**
	 * Hands one write to the storage adapter, for saveWalletData once the
	 * write's turn has come. Never rejects.
	 *
	 * A refusal is reported to onMessage here, once per write the adapter
	 * made, because many writers have no caller to answer to: refresh steps,
	 * startup and background updates.
	 * @private
	 * @param {TWalletDataKeys} key
	 * @param {string} walletDataKey The storage key, fixed when the write was issued.
	 * @param {TWalletWrite} write
	 * @returns {Promise<Result<string>>}
	 */
	private async writeWalletData(
		key: TWalletDataKeys,
		walletDataKey: TWalletStorageKey,
		write: TWalletWrite
	): Promise<Result<string>> {
		let cause: string;
		try {
			// stop() clears the adapter on purpose, so that work it walked away
			// from cannot write after it. A write still waiting its turn then
			// was accepted and never made, and its caller has to hear that.
			if (!this._setData) {
				return err(
					`Wallet stopped before the queued write of ${walletDataKey} could run; it was not saved.`
				);
			}
			// Changes are only queued with setTransactionChanges set, and stop()
			// clears it along with setData.
			const res =
				'changes' in write
					? await this._setTransactionChanges!(
							walletDataKey as TWalletStorageKey<'transactions'>,
							write.changes
					  )
					: await this._setData(walletDataKey, write.data);
			// Adapters written in JS may resolve something that is not a
			// Result at all; only an explicit Err counts as a failure.
			if (!(typeof res?.isErr === 'function' && res.isErr())) {
				return ok(`${walletDataKey} data saved successfully`);
			}
			cause = res.error.message;
		} catch (error) {
			cause = `${error}`;
		}
		// An adapter that throws synchronously lands here before saveWalletData
		// has registered this write. A listener that saves again has to find it
		// registered, or its write skips the queue and can land after a newer one.
		await Promise.resolve();
		if (key === 'transactions') {
			this.keepRefusedTransactions(walletDataKey, write);
		}
		try {
			this.sendMessage('storageWriteFailed', {
				key,
				storageKey: walletDataKey,
				error: cause
			});
		} catch {
			// A listener that throws must not make this write reject.
		}
		return err(`Error saving wallet data for ${walletDataKey}: ${cause}`);
	}

	/**
	 * Hands a refused write of the transaction map to the next write of it:
	 * the first one waiting its turn behind this one, or else the next one
	 * issued. A write to another network's key may have queued after that
	 * first one, so it need not be the newest.
	 * @private
	 * @param {string} walletDataKey
	 * @param {TWalletWrite} write
	 */
	private keepRefusedTransactions(
		walletDataKey: TWalletStorageKey,
		write: TWalletWrite
	): void {
		const waiting = this.waitingWrites.transactions?.find(
			(queued) => queued.walletDataKey === walletDataKey
		);
		if (waiting) {
			waiting.write = mergeWrites(write, waiting.write);
			return;
		}
		const older = this.refusedTransactionWrites.get(walletDataKey);
		this.refusedTransactionWrites.set(
			walletDataKey,
			older ? mergeWrites(older, write) : write
		);
	}

	/**
	 * Retrieves, formats & stores the transaction history for the selected wallet/network.
	 * @param {boolean} [scanAllAddresses]
	 * @param {boolean} [replaceStoredTransactions] Setting this to true will set scanAllAddresses to true as well.
	 * @param {TAddressScan} [scan] A refresh's gap-limit scan. While it is
	 * current, the history it was answered is not asked for again.
	 * @returns {Promise<Result<string | undefined>>}
	 */
	public async updateTransactions({
		scanAllAddresses = false,
		replaceStoredTransactions = false,
		scan
	}: {
		scanAllAddresses?: boolean;
		replaceStoredTransactions?: boolean;
		scan?: TAddressScan;
	}): Promise<Result<string | undefined>> {
		// The whole lookup goes to one Electrum instance. switchNetwork replaces
		// it along with the data, so a history answered after it is the network
		// the wallet left, and merging it would file that network's transactions
		// under this one (#1636).
		const electrum = this.electrum;
		const switched =
			'The wallet switched networks while the transactions were read.';
		//Check existing unconfirmed transactions and remove any that are confirmed.
		//If the tx is reorg'd or bumped from the mempool and no longer exists, the transaction will be removed from the store and updated in the activity list.
		await this.checkUnconfirmedTransactions();
		if (this.electrum !== electrum) return err(switched);

		// Every transaction's clearing count as this refresh's lookup goes out.
		// A record's height and address come from its address history entry, so
		// an answer is only as new as the history call below. A clearing that
		// lands after this point, from a check beside this refresh, may rest on
		// a newer answer than this one, so it stands on every branch below: the
		// record is neither rewritten from this answer nor watched again, and
		// the next refresh reads it again if the transaction really is back.
		// This refresh's own check, and the forced refresh nested in its rescan,
		// are done by now, so neither counts as newer (issues #945 and #964).
		const clearingsAtLookup = new Map(this._ghostClearings);

		// The gap-limit scan's answers are older than the check above, so they
		// stand in for this lookup only if nothing has been cleared or repaired
		// since they were asked for. Then the counts above are also the ones
		// they went out at, and no answer can undo a repair.
		// Otherwise an empty map, which still tells settleGoneCoins which
		// addresses the server answered.
		const answered = scan?.current()
			? scan.history
			: new Map<string, TTxResult[]>();
		const gone = new Map(this._goneCoins);
		const goneAddresses: IAddresses = {};
		for (const address of gone.values()) {
			goneAddresses[address.scriptHash] = address;
		}
		const history = await electrum.getAddressHistory({
			scanAllAddresses: scanAllAddresses || replaceStoredTransactions,
			answered,
			additionalScriptHashes: goneAddresses
		});
		if (history.isErr()) {
			return err(history.error);
		}
		if (!history.value.length) {
			this.settleGoneCoins(gone, answered, {});
			return ok(undefined);
		}

		// The history has an entry for every wallet address a transaction
		// touches. Fetch each transaction once. Its last entry is the one kept,
		// since that is whose address formatTransactions recorded when it was
		// handed every copy.
		const byTxHash = new Map<string, IGetAddressHistoryResponse>();
		for (const entry of history.value) byTxHash.set(entry.tx_hash, entry);
		// Filter out transactions that are already confirmed.
		let filteredTxHashes = [...byTxHash.values()];
		if (!replaceStoredTransactions) {
			filteredTxHashes = filteredTxHashes.filter((tx) => {
				return !((this._data.transactions[tx.tx_hash]?.height ?? 0) >= 6);
			});
		}
		const getTransactionsResponse = await electrum.getTransactions({
			txHashes: filteredTxHashes
		});
		if (getTransactionsResponse.isErr()) {
			return err(getTransactionsResponse.error);
		}

		const formatTransactionsResponse = await this.formatTransactions({
			transactions: getTransactionsResponse.value.data
		});
		if (formatTransactionsResponse.isErr()) {
			return err(formatTransactionsResponse.error);
		}
		// A transaction whose batch or entry failed, or whose inputs could not
		// all be looked up, is left out of the answer rather than failing it,
		// and only a full refresh asks for it again.
		if (
			Object.keys(formatTransactionsResponse.value).length <
			filteredTxHashes.length
		) {
			this._refreshFailed = true;
		}
		// Nothing below awaits before the records are merged, so this is the
		// last point a switch can have landed before the write.
		if (this.electrum !== electrum) return err(switched);
		// The answers this refresh may still act on: every transaction no
		// clearing has landed on since its lookup went out. Both the watch
		// below and the record writes are taken from this one map, since
		// updateGhostTransactions relies on a refresh that reads a record as
		// back watching it in the same stretch. Nothing awaits between here and
		// the merge into the transactions map, so no clearing can land in
		// between (issue #964).
		const fresh: IFormattedTransactions = {};
		for (const [txid, transaction] of Object.entries(
			formatTransactionsResponse.value
		)) {
			if (
				(this._ghostClearings.get(txid) ?? 0) ===
				(clearingsAtLookup.get(txid) ?? 0)
			) {
				fresh[txid] = transaction;
			}
		}
		// Every record in fresh is stored by the time this returns, if it is
		// not already.
		this.settleGoneCoins(gone, answered, fresh);

		// Add unconfirmed transactions.
		// No need to wait for this to finish.
		void this.addUnconfirmedTransactions({
			transactions: fresh
		});

		if (replaceStoredTransactions) {
			// No need to check the existing txs since we're replacing them. Update
			// with the fresh answers. A transaction this refresh looked up but has
			// no fresh answer for keeps the record it has, since the missing answer
			// says nothing about it: a clearing landed on it meanwhile (issue
			// #964), the server answered its entry with an error (issue #934), or
			// its batch failed (issue #872).
			const next: IFormattedTransactions = { ...fresh };
			for (const { tx_hash } of filteredTxHashes) {
				const kept = this._data.transactions[tx_hash];
				if (!(tx_hash in next) && kept) next[tx_hash] = kept;
			}
			this._data.transactions = next;
			await this.saveWalletData('transactions', this._data.transactions);
			return ok(undefined);
		}

		// Handle new or updated transactions.
		const formattedTransactions: IFormattedTransactions = {};

		let notificationTxid: string | undefined;
		const storedTransactions = this._data.transactions;
		const confirmedTxs: TTransactionMessage[] = [];
		const receivedTxs: TTransactionMessage[] = [];
		const sentTxs: TTransactionMessage[] = [];

		Object.keys(fresh).forEach((txid) => {
			const stored = storedTransactions[txid];
			const isNew = !stored;
			// The ghost path leaves a cleared record at height 0, and a transaction
			// back in the mempool returns at height 0 too, so only its exists flag
			// changed. The server has just served it, and the record was cleared
			// before this lookup went out, so it is pending again (issue #945).
			const returned = stored?.exists === false;
			//If the tx is new, was cleared and is back, or now has a different block height
			if (isNew || returned || stored.height !== fresh[txid].height) {
				formattedTransactions[txid] = {
					...fresh[txid],
					// Keep the previous timestamp if the tx is not new.
					timestamp:
						storedTransactions[txid]?.timestamp ??
						fresh[txid]?.timestamp ??
						Date.now()
				};
				// A confirmation is a transition: a transaction the wallet already
				// held moving from the mempool into a block. A transaction first
				// discovered with a height, found at a catch-up sync after
				// downtime, is one piece of news and not two; its appearance
				// message already carries the height, and announcing its
				// confirmation as well produced two messages for one discovery,
				// in reverse order, since confirmations are sent before
				// appearances below. A height moving between blocks in a reorg
				// is not a confirmation either, and the reorg path has its own
				// message.
				if (
					!isNew &&
					(stored.height ?? 0) <= 0 &&
					(formattedTransactions[txid]?.height ?? 0) > 0
				) {
					confirmedTxs.push({ transaction: formattedTransactions[txid] });
				}
			}

			// if the tx is new, incoming but not from a transfer - show notification
			if (isNew) {
				if (fresh[txid].type === EPaymentType.received) {
					receivedTxs.push({ transaction: fresh[txid] });
				} else if (fresh[txid].type === EPaymentType.sent) {
					sentTxs.push({ transaction: fresh[txid] });
				}
				notificationTxid = txid;
			}
		});

		//No new or updated transactions
		if (!Object.keys(formattedTransactions).length) {
			return ok(undefined);
		}

		this._data.transactions = {
			...this._data.transactions,
			...formattedTransactions
		};
		await this.saveTransactions(Object.keys(formattedTransactions));

		confirmedTxs.forEach((tx) => {
			this.sendMessage('transactionConfirmed', tx);
		});

		sentTxs.forEach((tx) => {
			this.sendMessage('transactionSent', tx);
		});

		const addresses = this._data.addresses;
		const utxoScriptHashes = new Set(
			this._data.utxos.map((utxo) => utxo.scriptHash)
		);
		const outsideGapLimitAddresses: {
			[key: string]: number[];
		} = {};
		for (const tx of receivedTxs) {
			// No need to scan an address with a saved UTXO.
			if (utxoScriptHashes.has(tx.transaction.scriptHash)) continue;
			for (const addressType in addresses) {
				const addressData: IAddresses = addresses[addressType as EAddressType];
				if (tx.transaction.scriptHash in addressData) {
					const address = addressData[tx.transaction.scriptHash];
					const index = address.index;
					const currentIndex =
						this._data.addressIndex[addressType as EAddressType].index;
					const diff = getAddressIndexDiff(index, currentIndex);
					if (diff > this.gapLimitOptions.lookBehind) {
						outsideGapLimitAddresses[addressType] = [
							...(outsideGapLimitAddresses[addressType] ?? []),
							index
						];
					}
					break;
				}
			}
		}
		if (receivedTxs.length > 0) {
			// Scan for received transactions to addresses out of the specified gap limit that we may still be subscribed to from the current session.
			for (const type of Object.keys(outsideGapLimitAddresses)) {
				const indexes = outsideGapLimitAddresses[type];
				if (indexes.length <= 0) continue;
				const lowestIndex = Math.min(...indexes);
				const addressType = type as EAddressType;
				await this.refreshUtxos({
					scanningStrategy: EScanningStrategy.startingIndex,
					addressIndex: lowestIndex - this.gapLimitOptions.lookBehind,
					changeAddressIndex:
						lowestIndex - this.gapLimitOptions.lookBehindChange,
					addressTypesToCheck: [addressType]
				});
			}
		}

		for (const tx of receivedTxs) {
			this.sendMessage('transactionReceived', tx);
		}

		return ok(notificationTxid);
	}

	/**
	 * Checks existing unconfirmed transactions that have been received and removes any that have >= 6 confirmations.
	 * If the tx is reorg'd or bumped from the mempool and no longer exists, the transaction
	 * will be removed from the store and updated in the activity list.
	 * @async
	 * @returns {Promise<Result<string>>}
	 */
	async checkUnconfirmedTransactions(
		reorgDetected = false
	): Promise<Result<string>> {
		try {
			// What the check below looks up. An entry a refresh adds while it
			// waits is in none of its results, and both branches below keep it.
			const observed = new Set(Object.keys(this.getUnconfirmedTransactions()));
			// switchNetwork replaces the Electrum instance along with the data. A
			// check answered after it judged the network the wallet left, and
			// every repair below would write that verdict into this one (#1636).
			const electrum = this.electrum;
			const switched =
				'The wallet switched networks while the unconfirmed transactions were checked.';
			const processRes = await this.processUnconfirmedTransactions();
			if (processRes.isErr()) {
				return err(processRes.error);
			}
			if (this.electrum !== electrum) return err(switched);

			const { unconfirmedTxs, outdatedTxs, ghostTxs } = processRes.value;
			// Each repair below returns early on a write that did not land, so Ok
			// means all of it is durable. An Err also leaves a reorg that
			// Electrum's header path found still owed, so it is reconciled again
			// on every header until storage recovers (issue #870).
			if (outdatedTxs.length > 0 || reorgDetected) {
				this.sendMessage('reorg', outdatedTxs);
				//We need to update the height of the transactions that were reorg'd out.
				const updated = await this.updateTransactionHeights(outdatedTxs);
				// Return before anything else is written. The main record is
				// already cleared in memory, so the copy under observation, still
				// at the lost block, is what asks for this repair again on the next
				// check, and every ghost of this round stays observed with it. A
				// refresh that finds the transaction in its address history again
				// rewrites that copy at zero, which ends that retry. The record in
				// memory is right either way and lands with the next write of the
				// transactions map, and a restart before then reads the lost block
				// from the stored record itself (issue #870).
				if (updated.isErr()) return err(updated.error);
				// That write was keyed to the network checked, but everything below
				// writes to whichever network is live once it lands.
				if (this.electrum !== electrum) return err(switched);
			}
			if (ghostTxs.length > 0) {
				this.sendMessage('rbf', ghostTxs);
				//We need to update the ghost transactions in the store & activity-list and rescan the addresses to get the correct balance.
				const updated = await this.updateGhostTransactions({
					txIds: ghostTxs,
					unconfirmedTxs,
					observed
				});
				if (updated.isErr()) return err(updated.error);
			} else {
				// As on the ghost path, an entry a refresh added while this check
				// waited is kept (issue #944).
				this._data.unconfirmedTransactions = this.keepAddedMeanwhile(
					unconfirmedTxs,
					observed
				);
				const saved = await this.saveWalletData(
					'unconfirmedTransactions',
					this._data.unconfirmedTransactions
				);
				// Already in memory, so the next check writes it again.
				if (saved.isErr()) return err(saved.error);
			}
			return ok('Successfully updated unconfirmed transactions.');
		} catch (e) {
			return err(e);
		}
	}

	/**
	 * This method processes all transactions with less than 6 confirmations and returns the following:
	 * 1. Transactions that still have less than 6 confirmations and can be considered unconfirmed. (unconfirmedTxs)
	 * 2. Transactions that have fewer confirmations than before due to a reorg. (outdatedTxs)
	 * 3. Transactions the server no longer has in the mempool or the chain. (ghostTxs)
	 * @private
	 * @async
	 * @returns {Promise<Result<TProcessUnconfirmedTransactions>>}
	 */
	private async processUnconfirmedTransactions(): Promise<
		Result<TProcessUnconfirmedTransactions>
	> {
		try {
			//Retrieve all unconfirmed transactions (tx less than 6 confirmations in this case) from the store
			const oldUnconfirmedTxs = this.getUnconfirmedTransactions();
			// A miss counted for a transaction no longer observed is over.
			for (const txid of this._noTxindexMisses.keys()) {
				if (!(txid in oldUnconfirmedTxs)) this._noTxindexMisses.delete(txid);
			}

			//Use electrum to check if the transaction was removed/bumped from the mempool or if it still exists.
			const tx_hashes: ITxHash[] = Object.values(oldUnconfirmedTxs).map(
				(transaction: IFormattedTransaction) => {
					return {
						tx_hash: transaction.txid,
						scriptHash: transaction.scriptHash
					};
				}
			);
			// A header that lands while the lookup is in flight is newer than the
			// answer, so the rule of issue #935 below judges by this one.
			const tipBeforeLookup = this._data.header?.height ?? 0;
			const txs = await this.electrum.getTransactions({
				txHashes: tx_hashes
			});
			if (txs.isErr()) {
				return err(txs.error);
			}

			const unconfirmedTxs: IFormattedTransactions = {};
			const outdatedTxs: IUtxo[] = []; //Transactions that have been pushed back into the mempool due to a reorg. We need to update the height.
			const ghostTxs: string[] = []; //Transactions that have been removed from the mempool and are no longer in the blockchain.
			const answered = new Set<string>();
			const tipHeight = this._data.header?.height ?? 0;
			txs.value.data.forEach((txData: ITransaction<IUtxo>) => {
				answered.add(txData.data.tx_hash);
				// The block this wallet last saw the transaction in, zero for none.
				// The main record counts as well: a repair whose write was lost
				// leaves the lost block there, while after a restart the copy
				// observed here may already read zero (issue #870).
				const oldHeight = Math.max(
					oldUnconfirmedTxs[txData.data.tx_hash]?.height ?? 0,
					this._data.transactions[txData.data.tx_hash]?.height ?? 0
				);
				// Check if the transaction has been removed from the mempool/still exists.
				if (
					!this.electrum.transactionExists(txData) ||
					// A node without a txindex searches only its mempool, and electrs
					// finds a confirmed transaction only in blocks it has indexed.
					// So that miss says nothing about a transaction never seen in a
					// block: one mined into a block electrs has not indexed yet gets
					// it too. And it counts only two blocks under the tip, since a
					// failover commonly lands on a server a block behind, and a
					// height written from a confirmation count runs a block low
					// (confirmationsToBlockHeight). A record nearer the tip keeps its
					// entry below and is asked about again on the next refresh
					// (issue #871).
					(oldHeight > 0 &&
						oldHeight < tipHeight - 1 &&
						this.electrum.transactionMissingWithoutTxindex(txData))
				) {
					//Transaction may have been removed/bumped from the mempool or potentially reorg'd out.
					ghostTxs.push(txData.data.tx_hash);
					return;
				}

				if (this.electrum.transactionMissingWithoutTxindex(txData)) {
					// For a record only ever seen in the mempool, which the rule above
					// keeps, the same miss is final once it outlasts two new blocks.
					// electrs indexes a block before it announces the block's header,
					// so once this wallet's tip has moved on, a transaction mined in
					// the meantime is found through electrs' index. The second block
					// covers a failover to a server a block behind, as above. So what
					// is still missing then was replaced or evicted from the mempool
					// (issue #935).
					//
					// Counted from no lower than the highest tip this wallet has
					// held, though: a failover to a server further behind lowers the
					// tip, and that server announces new blocks while it catches up to
					// the one the transaction may be in. Nor from lower than a block
					// the record was seen in, which leaves such a record to the rule
					// above. Nothing is counted before the wallet knows a tip, and the
					// count stays until the transaction is answered for or leaves
					// observation.
					const firstMiss = this._noTxindexMisses.get(txData.data.tx_hash);
					if (firstMiss === undefined) {
						if (tipHeight > 0) {
							this._noTxindexMisses.set(
								txData.data.tx_hash,
								Math.max(tipHeight, this._replacedTipHeight)
							);
						}
					} else if (
						Math.min(tipBeforeLookup, tipHeight) -
							Math.max(firstMiss, oldHeight) >=
						2
					) {
						ghostTxs.push(txData.data.tx_hash);
						return;
					}
				}

				if (!txData.result) {
					// An entry error that is not a "no such transaction" (a busy or
					// overloaded server, say) says nothing about where the transaction
					// is, so it must not be read as zero confirmations. Keep what is
					// already stored and ask again next refresh.
					unconfirmedTxs[txData.data.tx_hash] =
						oldUnconfirmedTxs[txData.data.tx_hash];
					return;
				}
				// Answered for, so whatever miss was counted is over.
				this._noTxindexMisses.delete(txData.data.tx_hash);

				if (!txData.result.confirmations) {
					// No confirmations is no block, which this wallet stores as height
					// zero, so a height it already holds is one a reorg undid. Not
					// confirmationsToBlockHeight, which answers the current TIP for
					// zero confirmations: that is above every stored height, so the
					// comparison never fired and the reorg went unseen (issue #863).
					if (oldHeight > 0) {
						//Transaction was reorg'd back to zero confirmations. Add it to the outdatedTxs array.
						outdatedTxs.push(txData.data);
					}
					unconfirmedTxs[txData.data.tx_hash] = {
						...oldUnconfirmedTxs[txData.data.tx_hash],
						height: 0
					};
					return;
				}

				//Check if the transaction has been confirmed.
				if (txData.result.confirmations < 6) {
					unconfirmedTxs[txData.data.tx_hash] = {
						...oldUnconfirmedTxs[txData.data.tx_hash],
						height: this.confirmationsToBlockHeight({
							confirmations: txData.result.confirmations
						})
					};
				}
			});

			// getTransactions batches its lookups and answers ok even when a whole
			// chunk failed, dropping that chunk's entries from the response. A hash
			// nothing answered for keeps the record it already has: rebuilding the
			// map from returned entries alone drops it from monitoring for good, so
			// a later reorg leaves it confirmed in the history with nothing left to
			// notice (issue #872).
			for (const [txid, transaction] of Object.entries(oldUnconfirmedTxs)) {
				if (answered.has(txid)) continue;
				unconfirmedTxs[txid] = transaction;
			}

			return ok({
				unconfirmedTxs,
				outdatedTxs,
				ghostTxs
			});
		} catch (e) {
			return err(e);
		}
	}

	/**
	 * Returns the current wallet's unconfirmed transactions from storage.
	 * @returns {Promise<Result<IFormattedTransactions>>}
	 */
	public getUnconfirmedTransactions(): IFormattedTransactions {
		const currentWallet = this._data;
		return currentWallet?.unconfirmedTransactions ?? {};
	}

	/**
	 * Returns the block height for a given number of confirmations from storage.
	 * @param {number} confirmations
	 * @param {number} [currentHeight]
	 * @param {Network} [selectedNetwork]
	 * @returns {number}
	 */
	public confirmationsToBlockHeight({
		confirmations,
		currentHeight
	}: {
		confirmations: number;
		currentHeight?: number;
	}): number {
		if (!currentHeight) {
			const header = this._data.header;
			currentHeight = header.height;
		}
		if (confirmations > currentHeight) {
			return 0;
		}
		return currentHeight - confirmations;
	}

	/**
	 * Updates & Saves header information to storage.
	 * @param headerData
	 * @returns {Promise<void>}
	 */
	public async updateHeader(headerData: IHeader): Promise<void> {
		this._replacedTipHeight = Math.max(
			this._replacedTipHeight,
			this._data.header?.height ?? 0
		);
		this._data.header = headerData;
		await this.saveWalletData('header', headerData);
	}

	/**
	 * What a check leaves under observation: the map it built, plus every entry
	 * a refresh added while it waited. Such an entry is not among what the
	 * check looked up, so it is in none of its results, and a record found
	 * already in a block is not fetched again: this entry is all that would
	 * notice a later reorg of it (issue #944). An entry the check did look up
	 * keeps the check's copy, so one it dropped stays dropped. Read after the
	 * check's last await, so an entry added during any of them is kept.
	 * @private
	 * @param {IFormattedTransactions} unconfirmedTxs The check's own map.
	 * @param {Set<string>} observed Every transaction that check looked up.
	 * @returns {IFormattedTransactions}
	 */
	private keepAddedMeanwhile(
		unconfirmedTxs: IFormattedTransactions,
		observed: Set<string>
	): IFormattedTransactions {
		const next: IFormattedTransactions = { ...unconfirmedTxs };
		for (const [txid, transaction] of Object.entries(
			this.getUnconfirmedTransactions()
		)) {
			if (!observed.has(txid)) next[txid] = transaction;
		}
		return next;
	}

	/**
	 * Removes transactions from the store and activity list.
	 * @private
	 * @async
	 * @param {string[]} txIds
	 * @param {IFormattedTransactions} unconfirmedTxs What the check that found
	 * them leaves under observation, these already left out.
	 * @param {Set<string>} observed Every transaction that check looked up.
	 * @returns {Promise<Result<string>>}
	 */
	private async updateGhostTransactions({
		txIds,
		unconfirmedTxs,
		observed
	}: {
		txIds: string[];
		unconfirmedTxs: IFormattedTransactions;
		observed: Set<string>;
	}): Promise<Result<string>> {
		try {
			// The check calls this right after confirming the network it judged
			// is still live. Each step below writes to the live one, so each
			// confirms it again after an await (#1636).
			const electrum = this.electrum;
			const switched =
				'The wallet switched networks while the ghost transactions were removed.';
			const transactions = this._data.transactions;
			txIds.forEach((txId) => {
				if (txId in transactions) {
					transactions[txId]['exists'] = false;
					this._ghostClearings.set(
						txId,
						(this._ghostClearings.get(txId) ?? 0) + 1
					);
					this._recordRepairs += 1;
					// A reorg'd out transaction no mempool took back is answered "no
					// such transaction" rather than with no confirmations: by a server
					// with a txindex always, and by electrs on a node without one for
					// a record seen in a block two or more under the tip (issue
					// #871), or once the miss outlasts two new blocks (issue #935).
					// So this is where that reorg lands, and the block it was found
					// in is gone with it (issue #863).
					transactions[txId].height = 0;
					delete transactions[txId].blockhash;
					delete transactions[txId].confirmTimestamp;
				}
			});
			this._data.transactions = transactions;
			const saved = await this.saveTransactions(
				txIds.filter((txId) => txId in transactions)
			);
			// Dropping the unconfirmed copy is what stops this transaction being
			// looked up again, so it may only happen once the repaired record is
			// durable. Otherwise a failed write leaves it stored as confirmed at a
			// lost block, and unwatched. The rescan waits for it too: its forced
			// refresh runs this check again, and a ghost still observed would
			// come straight back here (issue #870).
			if (saved.isErr()) return err(saved.error);
			if (this.electrum !== electrum) return err(switched);

			// The check's own map rather than the old one less these ghosts: a
			// transaction the same round found back in the mempool is observed at
			// zero from now on, where its old copy would report the same reorg
			// again on the next check.
			const next = this.keepAddedMeanwhile(unconfirmedTxs, observed);
			// A refresh whose lookup went out during the write above, after these
			// clearings, may have been served one of these ghosts, read it as back
			// and watched it again. Its record no longer reads cleared, and
			// dropping its entry would leave it held and unwatched, so a later
			// loss would never show. The next check judges it again instead
			// (issue #945). A refresh whose lookup went out before these
			// clearings leaves them be (issue #964).
			for (const txId of txIds) {
				const live = this._data.unconfirmedTransactions[txId];
				const record = this._data.transactions[txId];
				if (live && record && record.exists !== false) next[txId] = live;
			}
			this._data.unconfirmedTransactions = next;
			// Their counted misses end here, with their observation, and not when
			// the check found them: a ghost whose write failed above is still
			// observed, and the next check clears it at once rather than counting
			// two more blocks (issue #935).
			for (const txId of txIds) this._noTxindexMisses.delete(txId);
			const savedUnconfirmed = await this.saveWalletData(
				'unconfirmedTransactions',
				next
			);
			// The rescan would reset the indexes and UTXOs of the network switched
			// to, whose balance these ghosts never touched.
			if (this.electrum !== electrum) return err(switched);

			//Rescan the addresses to get the correct balance.
			await this._rescanAddresses({
				shouldClearAddresses: false // No need to clear addresses since we are only updating the balance.
			});
			// Reported only after the rescan. Memory no longer observes these
			// ghosts, so nothing in this session would rescan for them again,
			// and a copy still on disk only repeats this repair after a restart.
			if (savedUnconfirmed.isErr()) return err(savedUnconfirmed.error);
			return ok('Successfully deleted transactions.');
		} catch (e) {
			return err(e);
		}
	}

	/**
	 * This method will clear the utxo array for each address type and reset the
	 * address indexes back to the original/default app values. Once cleared & reset
	 * the app will rescan the wallet's addresses from index zero at the standard gap
	 * limit or higher (if previously set higher by the user). Stops with an Err,
	 * leaving the network switched to untouched, if the wallet switches networks
	 * partway.
	 * @async
	 * @param {boolean} [shouldClearAddresses] - Clears and re-generates all addresses when true.
	 * @param shouldClearTransactions
	 * @returns {Promise<Result<IWalletData>>} A frozen copy of the data once
	 * the rescan ends.
	 */
	public async rescanAddresses({
		shouldClearAddresses,
		shouldClearTransactions
	}: {
		shouldClearAddresses?: boolean;
		shouldClearTransactions?: boolean;
	}): Promise<Result<IWalletData>> {
		return this._snapshotOf(
			await this._rescanAddresses({
				shouldClearAddresses,
				shouldClearTransactions
			})
		);
	}

	/**
	 * rescanAddresses without the copy of the data, for the ghost repair.
	 * @private
	 */
	private async _rescanAddresses({
		shouldClearAddresses = true, // It's assumed we want to clear addresses in this method unless explicitly set to false.
		shouldClearTransactions = false // We'll lose some timestamp information about the transactions if we clear them. So it's set to false by default.
	}: {
		shouldClearAddresses?: boolean;
		shouldClearTransactions?: boolean;
	}): Promise<Result<void>> {
		// switchNetwork replaces the Electrum instance along with the data, and
		// each step below resets whichever network is live when it starts. One
		// started after a switch would rewind the receive index of the network
		// switched to, and reissue its addresses (#1807).
		const electrum = this.electrum;
		const switched =
			'The wallet switched networks while its addresses were rescanned.';
		// If the gap limit settings are less than the standard, ensure we set the standard gap limit before rescanning.
		const currentGapLimitOptions = this.gapLimitOptions;
		if (
			currentGapLimitOptions.lookBehind < GAP_LIMIT ||
			currentGapLimitOptions.lookAhead < GAP_LIMIT ||
			currentGapLimitOptions.lookBehindChange < GAP_LIMIT_CHANGE ||
			currentGapLimitOptions.lookAheadChange < GAP_LIMIT_CHANGE
		) {
			this.updateGapLimit({
				lookBehind:
					currentGapLimitOptions.lookBehind < GAP_LIMIT
						? GAP_LIMIT
						: currentGapLimitOptions.lookBehind,
				lookAhead:
					currentGapLimitOptions.lookAhead < GAP_LIMIT
						? GAP_LIMIT
						: currentGapLimitOptions.lookAhead,
				lookBehindChange:
					currentGapLimitOptions.lookBehindChange < GAP_LIMIT_CHANGE
						? GAP_LIMIT_CHANGE
						: currentGapLimitOptions.lookBehindChange,
				lookAheadChange:
					currentGapLimitOptions.lookAheadChange < GAP_LIMIT_CHANGE
						? GAP_LIMIT_CHANGE
						: currentGapLimitOptions.lookAheadChange
			});
		}
		try {
			if (shouldClearAddresses) {
				await this.clearAddresses();
				if (this.electrum !== electrum) return err(switched);
			}
			if (shouldClearTransactions) {
				await this.clearTransactions();
				if (this.electrum !== electrum) return err(switched);
			}
			await this.clearUtxos();
			if (this.electrum !== electrum) return err(switched);
			await this.resetAddressIndexes();
			if (this.electrum !== electrum) return err(switched);
			// Wait to generate our zero index addresses.
			await this.setZeroIndexAddresses();
			if (this.electrum !== electrum) return err(switched);
			return await this._refresh({
				scanAllAddresses: true,
				force: true
			});
		} finally {
			// Revert gap limit options to the original settings. They carry
			// across a switch, so this runs on every return.
			this.updateGapLimit(currentGapLimitOptions);
		}
	}

	/**
	 * Clears the UTXO array and balance from storage. A write storage refuses
	 * is logged, and the next applied scan writes both again.
	 * @public
	 * @async
	 * @returns {Promise<string>}
	 */
	public async clearUtxos(): Promise<string> {
		this._data.balance = 0;
		this._data.utxos = [];
		this._immatureUtxos = [];
		await this.saveUtxoState();
		return "Successfully cleared UTXO's.";
	}

	/**
	 * What a send answers when the UTXO set is empty.
	 * @returns {string}
	 */
	private noUtxosError(): string {
		const immature = this._immatureUtxos.reduce(
			(sum, utxo) => sum + utxo.value,
			0
		);
		return immature
			? `No spendable UTXOs available. ${immature} sats in coinbase outputs have not matured.`
			: 'No UTXOs available.';
	}

	/**
	 * Clears the transactions object for a given wallet and network from storage.
	 * @private
	 * @returns {string}
	 */
	private async clearTransactions(): Promise<string> {
		this._data.transactions = getDefaultWalletData().transactions;
		await this.saveWalletData('transactions', this._data.transactions);
		return 'Successfully reset transactions.';
	}

	/**
	 * Clears the addresses and changeAddresses object for a given wallet and network.
	 * @private
	 * @async
	 * @returns {Promise<string>}
	 */
	private async clearAddresses(): Promise<string> {
		this._data.addresses = getAddressTypeContent<IAddresses>({});
		this._data.changeAddresses = getAddressTypeContent<IAddresses>({});
		await Promise.all([
			this.saveAddressMap('addresses'),
			this.saveAddressMap('changeAddresses')
		]);
		return 'Successfully reset transactions.';
	}

	/**
	 * Updates the confirmation state of activity item transactions that were reorg'd out.
	 * @private
	 * @async
	 * @param {IUtxo[]} txs
	 * @returns {Promise<Result<string>>}
	 */
	private async updateTransactionHeights(
		txs: IUtxo[]
	): Promise<Result<string>> {
		const updated: string[] = [];
		const transactions = this._data.transactions;
		txs.forEach((tx) => {
			const txId = tx.tx_hash;
			if (txId in transactions) {
				// The height, not the timestamp, is what every consumer reads a
				// transaction as confirmed from, so clearing the timestamp alone
				// left the history reporting a confirmation at a block the chain no
				// longer has (issue #863).
				transactions[txId].height = 0;
				delete transactions[txId].blockhash;
				delete transactions[txId].confirmTimestamp;
				this._recordRepairs += 1;
				updated.push(txId);
			}
		});
		if (updated.length) {
			const saved = await this.saveTransactions(updated);
			if (saved.isErr()) return err(saved.error);
		}
		return ok('Successfully updated reorg transactions.');
	}

	/**
	 * Parses and adds unconfirmed transactions to the store.
	 * @private
	 * @async
	 * @param {IFormattedTransactions} transactions
	 * @returns {Result<string>}
	 */
	private async addUnconfirmedTransactions({
		transactions
	}: {
		transactions: IFormattedTransactions;
	}): Promise<Result<string>> {
		try {
			const unconfirmedTransactions: IFormattedTransactions = {};
			Object.keys(transactions).forEach((key) => {
				const confirmations = this.blockHeightToConfirmations({
					blockHeight: transactions[key]?.height ?? 0
				});
				if (confirmations < 6) {
					unconfirmedTransactions[key] = transactions[key];
				}
			});

			if (!Object.keys(unconfirmedTransactions).length) {
				return ok('No unconfirmed transactions found.');
			}

			this._data.unconfirmedTransactions = {
				...this._data.unconfirmedTransactions,
				...unconfirmedTransactions
			};

			const saved = await this.saveWalletData(
				'unconfirmedTransactions',
				this._data.unconfirmedTransactions
			);
			if (saved.isErr()) return err(saved.error);
			return ok('Successfully updated unconfirmed transactions.');
		} catch (e) {
			this.logger.error('Failed to update unconfirmed transactions.', e);
			return err(e);
		}
	}

	/**
	 * Returns the number of confirmations for a given block height.
	 * @param {number} height
	 * @param {number} [currentHeight]
	 * @returns {number}
	 */
	public blockHeightToConfirmations({
		blockHeight,
		currentHeight
	}: {
		blockHeight?: number;
		currentHeight?: number;
	}): number {
		if (!blockHeight || blockHeight <= 0) {
			return 0;
		}
		if (!currentHeight) {
			const header = this.electrum.getBlockHeader();
			currentHeight = header.height;
		}
		if (currentHeight < blockHeight) {
			return 0;
		}
		return currentHeight - blockHeight + 1;
	}

	/**
	 * Formats the provided transaction.
	 *
	 * A transaction is left out of the result, like an entry the server
	 * answered with an error, when the previous output of any of its inputs
	 * could not be looked up (issue #965). The caller keeps whatever record it
	 * has for it and the next refresh tries again.
	 * @async
	 * @param {ITransaction<IUtxo>[]} transactions
	 * @returns {Promise<Result<IFormattedTransactions>>}
	 */
	public async formatTransactions({
		transactions
	}: {
		transactions: ITransaction<IUtxo>[];
	}): Promise<Result<IFormattedTransactions>> {
		if (transactions.length < 1) {
			return ok({});
		}
		const currentWallet = this._data;

		// Batch and pre-fetch input data.
		const inputs: { tx_hash: string; vout: number }[] = [];
		transactions.forEach(({ result }) => {
			if (result?.vin) {
				result.vin.forEach((v) => {
					// A coinbase input has no previous output to fetch (its vin
					// carries `coinbase` instead of txid/vout), e.g. mining
					// directly to a wallet address on regtest. Requesting it
					// spams the Electrum server with invalid-params errors
					// (issue #548).
					if (!('txid' in v) || v.txid === undefined || v.vout === undefined) {
						return;
					}
					inputs.push({ tx_hash: v.txid, vout: v.vout });
				});
			}
		});
		const inputDataResponse = await this._getInputData({
			inputs
		});
		if (inputDataResponse.isErr()) {
			return err(
				inputDataResponse.error?.message ?? 'Unable to get input data.'
			);
		}
		const { inputData, unresolved } = inputDataResponse.value;
		const ownAddresses = this._getAddressLookup(currentWallet).addresses;

		const formattedTransactions: IFormattedTransactions = {};
		const heldBack: string[] = [];
		transactions.forEach(({ data, result }) => {
			// An entry the server answered with an error carries no result
			// (issue #934). Skip it and format the rest of the batch.
			if (!result?.txid) {
				return;
			}

			// Hold back a transaction with an input whose previous output could
			// not be looked up. Formatted from a partial answer, the wallet's own
			// send has no matched input value and reads as received, with its
			// change as the value and a fee that is off by the missing input. It
			// has to be any input, not only one spending a transaction the wallet
			// knows: on a restore the history scan covers a window of addresses at
			// a time (filterAddressesForGapLimit), so the wallet's own funding
			// transaction may not be known yet. Left out here, the transaction is
			// neither recorded nor announced and the next refresh tries again.
			// The balance does not depend on it, since UTXOs are read separately
			// (issue #965).
			const unresolvedInput = result.vin.some(
				(vin) =>
					'txid' in vin &&
					vin.txid !== undefined &&
					vin.vout !== undefined &&
					unresolved.has(`${vin.txid}${vin.vout}`)
			);
			if (unresolvedInput) {
				heldBack.push(result.txid);
				return;
			}

			let totalInputValue = 0; // Total value of all inputs.
			let matchedInputValue = 0; // Total value of all inputs with addresses that belong to this wallet.
			let totalOutputValue = 0; // Total value of all outputs.
			let matchedOutputValue = 0; // Total value of all outputs with addresses that belong to this wallet.
			// The same four in sats, summed per input and output so no rounding
			// of the BTC sums reaches them.
			let totalInputSats = 0;
			let matchedInputSats = 0;
			let totalOutputSats = 0;
			let matchedOutputSats = 0;
			let messages: string[] = []; // Array of OP_RETURN messages.

			//Iterate over each input
			let isCoinbase = false;
			// Per transaction: a flag shared by the batch marked every transaction
			// after a signalling one as rbf too (issue #941).
			let rbf = false;
			result.vin.map((vin) => {
				//Push any OP_RETURN messages to messages array
				try {
					if ('scriptSig' in vin) {
						const asm = vin.scriptSig.asm;
						if (asm !== '' && asm.includes('OP_RETURN')) {
							const OpReturnMessages = decodeOpReturnMessage(asm);
							messages = messages.concat(OpReturnMessages);
						}
					}
				} catch {}

				try {
					// Check if rbf was enabled for this transaction.
					if (vin.sequence < 0xffffffff - 1) rbf = true;
				} catch {}

				// A coinbase input has no previous output (issue #548): nothing
				// to look up, and its presence marks the whole transaction as
				// coinbase for the fee handling below.
				if (
					!('txid' in vin) ||
					vin.txid === undefined ||
					vin.vout === undefined
				) {
					isCoinbase = true;
					return;
				}
				const key = `${vin.txid}${vin.vout}`;
				if (key in inputData) {
					const { addresses: _addresses, value } = inputData[key];
					const sats = btcToSats(value);
					totalInputValue = totalInputValue + value;
					totalInputSats += sats;
					_addresses.map((address) => {
						if (ownAddresses.has(address)) {
							matchedInputValue = matchedInputValue + value;
							matchedInputSats += sats;
						}
					});
				}
			});

			//Iterate over each output
			result.vout.map(({ scriptPubKey, value }) => {
				const _addresses = scriptPubKey.addresses
					? scriptPubKey.addresses
					: scriptPubKey.address
					? [scriptPubKey.address]
					: [];
				const sats = btcToSats(value);
				totalOutputValue = totalOutputValue + value;
				totalOutputSats += sats;
				_addresses.map((address) => {
					if (ownAddresses.has(address)) {
						matchedOutputValue = matchedOutputValue + value;
						matchedOutputSats += sats;
					}
				});
			});

			const txid = result.txid;
			const type =
				matchedInputValue > matchedOutputValue
					? EPaymentType.sent
					: EPaymentType.received;
			const totalMatchedValue = matchedOutputValue - matchedInputValue;
			const value = Number(totalMatchedValue.toFixed(8));
			// A coinbase transaction has no funding inputs: with its nonexistent
			// prevout filtered, totalInputValue is 0 and the generic
			// |inputs - outputs| formula would report the ENTIRE block reward
			// as the fee at an absurd feerate (issue #548 review: a 50 BTC
			// coinbase read as a 50 BTC fee). A coinbase pays no fee; it
			// collects the block's fees.
			const totalValue = isCoinbase ? 0 : totalInputValue - totalOutputValue;
			const fee = Number(Math.abs(totalValue).toFixed(8));
			const feeSats = isCoinbase
				? 0
				: Math.abs(totalInputSats - totalOutputSats);
			const vsize = result.vsize;
			const satsPerByte = Math.round(feeSats / vsize);
			const { address, height, scriptHash } = data;
			let timestamp = Date.now();
			let confirmTimestamp: number | undefined;
			const blockhash = result.blockhash;

			if (height > 0 && result.blocktime) {
				confirmTimestamp = result.blocktime * 1000;
				//In the event we're recovering, set the older timestamp.
				if (confirmTimestamp < timestamp) {
					timestamp = confirmTimestamp;
				}
			}

			formattedTransactions[txid] = {
				address,
				blockhash,
				height,
				scriptHash,
				totalInputValue,
				totalInputSats,
				matchedInputValue,
				matchedInputSats,
				totalOutputValue,
				totalOutputSats,
				matchedOutputValue,
				matchedOutputSats,
				fee,
				feeSats,
				satsPerByte,
				type,
				value,
				valueSats: matchedOutputSats - matchedInputSats,
				txid,
				messages,
				timestamp,
				confirmTimestamp,
				vin: trimInputs(result.vin),
				rbf,
				exists: true,
				vsize
			};
		});

		if (heldBack.length) {
			this.logger.warn(
				'Holding back transactions whose inputs could not all be looked up, to retry on the next refresh:',
				heldBack
			);
		}

		return ok(formattedTransactions);
	}

	/**
	 * Asks Electrum for the previous output each outpoint names. The result is
	 * keyed `${txid}${vout}`.
	 *
	 * An input whose previous output could not be looked up, even on a retry,
	 * is missing from the result. formatTransactions holds back a transaction
	 * with such an input rather than format it from a partial answer (issue
	 * #965).
	 * @async
	 * @param {IOutpoint[]} inputs
	 * @returns {Promise<Result<InputData>>}
	 */
	public async fetchInputData({
		inputs
	}: {
		inputs: IOutpoint[];
	}): Promise<Result<InputData>> {
		const res = await this._getInputData({
			inputs: inputs.map(({ txid, vout }) => ({ tx_hash: txid, vout }))
		});
		if (res.isErr()) return err(res.error);
		return ok(res.value.inputData);
	}

	/**
	 * Looks up the previous output of each input, and names the inputs it
	 * could not resolve.
	 *
	 * An input is unresolved when no usable answer came back for it on the
	 * first attempt or on a retry: the server answered it with an error, with
	 * nothing, or with a transaction lacking that output. It is found by what
	 * is missing rather than by the error branch, so each of these is retried
	 * and reported. Inputs are keyed as formatTransactions looks them up,
	 * `${tx_hash}${vout}`, taken from the request. An input the server calls
	 * too large to send is neither retried nor unresolved, since that answer
	 * does not change (issue #965).
	 *
	 * Each parent transaction is requested once however many inputs spend it,
	 * and an output looked up before is not requested again (issue #1658).
	 * @private
	 * @async
	 * @param {{tx_hash: string, vout: number}[]} inputs
	 * @returns {Promise<Result<{ inputData: InputData; unresolved: Set<string> }>>}
	 */
	private async _getInputData({
		inputs
	}: {
		inputs: { tx_hash: string; vout: number }[];
	}): Promise<Result<{ inputData: InputData; unresolved: Set<string> }>> {
		try {
			// Defense-in-depth behind the updateTransactions guard: never ask
			// the server for a prevout that does not exist (coinbase inputs
			// surface as undefined tx_hash/vout; issue #548).
			inputs = inputs.filter(
				(i) => i.tx_hash !== undefined && i.vout !== undefined
			);
			const inputData: InputData = {};
			// The last error the server answered each input with.
			const errors = new Map<string, { code?: number; message?: string }>();
			// Inputs Electrum considers too large to send. No point in asking for
			// them again, so they are logged and skipped.
			const tooLarge = new Set<string>();

			// The inputs still to look up, by the transaction they spend. One
			// answer serves every input spending that transaction.
			const byParent = new Map<string, { tx_hash: string; vout: number }[]>();
			for (const input of inputs) {
				const key = `${input.tx_hash}${input.vout}`;
				const known = this._prevouts.get(key);
				if (known) {
					this._rememberPrevout(key, known);
					inputData[key] = { ...known, addresses: [...known.addresses] };
					continue;
				}
				const spending = byParent.get(input.tx_hash);
				if (spending) spending.push(input);
				else byParent.set(input.tx_hash, [input]);
			}

			const read = (
				answers: ITransaction<{ tx_hash: string; vout: number }>[]
			): void => {
				for (const { data, result, error } of answers) {
					if (!data) continue;
					for (const input of byParent.get(data.tx_hash) ?? []) {
						const key = `${input.tx_hash}${input.vout}`;
						const output = result?.vout?.[input.vout];
						if (output?.scriptPubKey) {
							const prevout = this._extractVoutData(output);
							inputData[key] = prevout;
							this._rememberPrevout(key, {
								...prevout,
								addresses: [...prevout.addresses]
							});
						} else if (error) {
							errors.set(key, error);
							if (/response too large/i.test(error.message ?? '')) {
								tooLarge.add(key);
								this._logGetInputDataError(error, input);
							}
						}
					}
				}
			};

			// Each parent is asked for under the first input spending it.
			const requests = [...byParent.values()].map((spending) => spending[0]);
			const batchLimit = this.electrum.batchLimit;
			for (let i = 0; i < requests.length; i += batchLimit) {
				const chunk = requests.slice(i, i + batchLimit);

				const getTransactionsResponse =
					await this.electrum.getTransactionsFromInputs({
						txHashes: chunk
					});
				if (getTransactionsResponse.isErr()) {
					return err(
						getTransactionsResponse.error?.message ??
							// @ts-ignore
							getTransactionsResponse.error?.data
					);
				}
				read(getTransactionsResponse.value.data);
			}

			// Every input still without a usable answer. Its parent is asked once
			// more.
			const missing = new Map<string, { tx_hash: string; vout: number }>();
			const retry = new Map<string, { tx_hash: string; vout: number }>();
			for (const input of inputs) {
				const key = `${input.tx_hash}${input.vout}`;
				if (!(key in inputData) && !tooLarge.has(key)) {
					missing.set(key, input);
					if (!retry.has(input.tx_hash)) retry.set(input.tx_hash, input);
				}
			}
			for (const input of retry.values()) {
				const getTransactionsResponse =
					await this.electrum.getTransactionsFromInputs({
						txHashes: [input]
					});
				if (getTransactionsResponse.isErr()) {
					return err(
						getTransactionsResponse.error?.message ??
							// @ts-ignore
							getTransactionsResponse.error?.data
					);
				}
				read(getTransactionsResponse.value.data);
			}

			const unresolved = new Set<string>();
			for (const [key, input] of missing) {
				if (key in inputData || tooLarge.has(key)) continue;
				unresolved.add(key);
				const error = errors.get(key);
				if (error) {
					this._logGetInputDataError(error, input);
				} else {
					this.logger.warn('No usable answer for input data of:', input);
				}
			}
			return ok({ inputData, unresolved });
		} catch (e) {
			return err(e);
		}
	}

	/**
	 * Stores a looked up previous output as the most recently used. Only the
	 * last MAX_REMEMBERED_PREVOUTS are kept.
	 * @private
	 * @param {string} key
	 * @param {InputData[string]} prevout
	 */
	private _rememberPrevout(key: string, prevout: InputData[string]): void {
		this._prevouts.delete(key);
		this._prevouts.set(key, prevout);
		for (const oldest of this._prevouts.keys()) {
			if (this._prevouts.size <= MAX_REMEMBERED_PREVOUTS) break;
			this._prevouts.delete(oldest);
		}
	}

	/**
	 * Extracts data from the provided vout.
	 * @private
	 * @param {IVout} vout
	 * @returns { addresses: string[]; value: number }
	 */
	private _extractVoutData(vout: IVout): {
		addresses: string[];
		value: number;
	} {
		const addresses = vout.scriptPubKey.addresses
			? vout.scriptPubKey.addresses
			: vout.scriptPubKey.address
			? [vout.scriptPubKey.address]
			: [];
		const value = vout.value;
		return { addresses, value };
	}

	/*
	 * Logs an error message when fetchInputData fails to retrieve getTransactionsFromInputs data.
	 * @private
	 * @param { code?: number; message?: string } error
	 * @param { tx_hash: string; vout: number } data
	 * @returns {void}
	 */
	private _logGetInputDataError(
		error: { code?: number; message?: string },
		data: { tx_hash: string; vout: number }
	): void {
		this.logger.error('\nError:', error);
		if (data) {
			this.logger.warn('Unable to retrieve input data for:', data);
		}
		if (error?.code && error.code === -32600)
			this.logger.info(
				'Suggestion: Please increase the response limit on your Electrum server.'
			);
	}

	/**
	 * Attempts to validate a given address.
	 * @param {string} address
	 * @returns {boolean}
	 */
	public validateAddress(address: string): boolean {
		return validateAddress({ address, network: this._network }).isValid;
	}

	/**
	 * Retrieves the next available change address data.
	 * @async
	 * @param {EAddressType} [addressType]
	 * @returns {Promise<Result<IAddress>>}
	 */
	public async getChangeAddress(
		addressType = this.addressType
	): Promise<Result<IAddress>> {
		const currentWallet = this._data;

		const changeAddressIndexContent =
			currentWallet.changeAddressIndex[addressType];

		if (
			changeAddressIndexContent?.address &&
			changeAddressIndexContent.index >= 0
		) {
			return ok(changeAddressIndexContent);
		}

		// It's possible we haven't set the change address index yet. Generate one on the fly.
		const generateAddressResponse = await this.generateAddresses({
			addressAmount: 0,
			changeAddressAmount: 1,
			addressType
		});
		if (generateAddressResponse.isErr()) {
			this.logger.warn(generateAddressResponse.error.message);
			return err('Unable to successfully generate a change address.');
		}
		// generateAddresses keys its result by scriptHash, so `[0]` read an
		// index that never exists and this leg answered ok(undefined) on a
		// wallet that had not yet set its indexes (issue #1064: the offline
		// force-close sweep leg on a never-synced wallet). Change index 0 is
		// what the first gap scan starts from on such a wallet, so it is
		// always inside the scan window.
		const generated = Object.values(
			generateAddressResponse.value.changeAddresses
		)[0];
		if (!generated?.address) {
			return err('Unable to successfully generate a change address.');
		}
		return ok(generated);
	}

	/**
	 * Fetches fee estimates for the provided network, honoring
	 * feeEstimationSource ('electrum' | 'http' | 'auto'):
	 * - 'electrum': connected Electrum server only; on failure the previous
	 *   estimates are returned rather than leaking the request to clearnet HTTP.
	 * - 'http': mempool.space with a blocktank fallback.
	 * - 'auto' (default): Electrum first, HTTP only when Electrum is
	 *   disconnected or returns unusable values.
	 * All remote-sourced rates are clamped to [1, MAX_FEE_RATE_SAT_PER_VBYTE].
	 * On regtest they are made up, or with estimateFeesOnRegtest as 'electrum'.
	 * @async
	 * @returns {Promise<IOnchainFees>}
	 */
	public async fetchFeeEstimates(
		network = this._network
	): Promise<IOnchainFees> {
		if (network === Network.regtest) {
			if (!this.estimateFeesOnRegtest) {
				return { ...defaultFeesShape, timestamp: Date.now() };
			}
			const fees = await this.fetchFeeEstimatesFromElectrum();
			return fees.isOk() ? fees.value : this.feeEstimates;
		}
		if (this.feeEstimationSource !== 'http') {
			const electrumFees = await this.fetchFeeEstimatesFromElectrum();
			if (electrumFees.isOk()) {
				return electrumFees.value;
			}
			if (this.feeEstimationSource === 'electrum') {
				return this.feeEstimates;
			}
		}
		return this.fetchFeeEstimatesFromHttp(network);
	}

	/**
	 * The last fee estimates that a server gave, with their time, or null when
	 * there are none: feeEstimates then holds the numbers a wallet starts with,
	 * or the ones it makes up on regtest.
	 * @returns {IOnchainFees | null}
	 */
	public lastFeeEstimates(): IOnchainFees | null {
		return this.feeEstimates.timestamp === defaultFeesShape.timestamp ||
			(this._network === Network.regtest && !this.estimateFeesOnRegtest)
			? null
			: this.feeEstimates;
	}

	/**
	 * Queries the connected Electrum server (blockchain.estimatefee) for fee
	 * estimates at the fast/normal/slow/minimum confirmation targets. Errs when
	 * disconnected or when any target returns an unusable value (-1).
	 * @async
	 * @returns {Promise<Result<IOnchainFees>>}
	 */
	public async fetchFeeEstimatesFromElectrum(): Promise<Result<IOnchainFees>> {
		if (!this.electrum.connectedToElectrum) {
			return err('Not connected to an Electrum server.');
		}
		// Confirmation targets (blocks) for fast/normal/slow/minimum.
		const targets = [2, 6, 24, 144];
		const results = await Promise.all(
			targets.map((blocks) => this.electrum.getFeeEstimate(blocks))
		);
		const [fast, normal, slow, minimum] = results;
		if (fast.isErr() || normal.isErr() || slow.isErr() || minimum.isErr()) {
			return err('Electrum returned unusable fee estimates.');
		}
		return ok({
			fast: fast.value,
			normal: normal.value,
			slow: slow.value,
			minimum: minimum.value,
			timestamp: Date.now()
		});
	}

	/**
	 * Fetches fee estimates over HTTP from mempool.space, falling back to
	 * blocktank if mempool.space is down.
	 * @async
	 * @param {Network} network
	 * @returns {Promise<IOnchainFees>}
	 */
	public async fetchFeeEstimatesFromHttp(
		network = this._network
	): Promise<IOnchainFees> {
		if (this.remainOffline) return this.feeEstimates;
		try {
			let urlModifier = '';
			if (network !== Network.bitcoin) {
				urlModifier = network === Network.signet ? 'signet/' : 'testnet/';
			}
			const response = await fetch(
				`https://mempool.space/${urlModifier}api/v1/fees/recommended`
			);
			const res = (await response.json()) as IGetFeeEstimatesResponse;
			const fast = clampFeeRate(res.fastestFee);
			const normal = clampFeeRate(res.halfHourFee);
			const slow = clampFeeRate(res.hourFee);
			const minimum = clampFeeRate(res.minimumFee);
			// clampFeeRate returns 0 for unusable (non-finite or <= 0) values.
			if (!(fast > 0 && normal > 0 && slow > 0 && minimum > 0)) {
				throw new Error('Unexpected response from mempool.space');
			}

			return {
				fast,
				normal,
				slow,
				minimum,
				timestamp: Date.now()
			};
		} catch {
			// Falls back to using blocktank for fee estimates if mempool.space is down.
			return this.fetchFallbackFeeEstimates(network);
		}
	}

	/**
	 * Fallback method to use blocktank for fee estimates if mempool.space is down.
	 * @param {Network} network
	 * @returns {Promise<IOnchainFees>}
	 */
	public async fetchFallbackFeeEstimates(
		network = this._network
	): Promise<IOnchainFees> {
		if (this.remainOffline) return this.feeEstimates;
		try {
			if (network !== Network.bitcoin) {
				return defaultFeesShape;
			}
			const url = 'https://api1.blocktank.to/api/info';
			const response = await fetch(url);
			const res = (await response.json()) as IBtInfo;
			// check the response for the expected properties
			if (
				!(
					res?.onchain?.feeRates?.fast > 0 &&
					res?.onchain?.feeRates?.mid > 0 &&
					res?.onchain?.feeRates?.slow > 0
				)
			) {
				throw new Error('Unexpected response from blocktank');
			}
			const fast = clampFeeRate(res.onchain.feeRates.fast);
			const normal = clampFeeRate(res.onchain.feeRates.mid);
			const slow = clampFeeRate(res.onchain.feeRates.slow);
			// clampFeeRate returns 0 for unusable (non-finite or <= 0) values.
			if (!(fast > 0 && normal > 0 && slow > 0)) {
				throw new Error('Unexpected response from blocktank');
			}
			return {
				fast,
				normal,
				slow,
				minimum: slow,
				timestamp: Date.now()
			};
		} catch (e) {
			this.logger.warn('Unable to fetch fee estimates.', e);
			return this.feeEstimates;
		}
	}

	/**
	 * Sets up the transaction object with existing inputs and change address information
	 * @async.
	 * @param {ISetupTransaction} params
	 * @returns {TSetupTransactionResponse}
	 */
	public async setupTransaction(
		params: ISetupTransaction = {}
	): Promise<TSetupTransactionResponse> {
		return await this.transaction.setupTransaction(params);
	}

	/**
	 * Returns a fee object for the current transaction.
	 * @param {number} [satsPerByte]
	 * @param {string} [message]
	 * @param {Partial<ISendTransaction>} [transaction]
	 * @param {boolean} [fundingLightning]
	 * @param {coinSelectPreference} [ECoinSelectPreference]
	 * @returns {Result<TGetTotalFeeObj>}
	 */
	public getFeeInfo({
		satsPerByte = this.feeEstimates.normal,
		message,
		transaction,
		fundingLightning = false,
		coinSelectPreference = this.coinSelectPreference
	}: {
		satsPerByte?: number;
		message?: string;
		transaction?: Partial<ISendTransaction>;
		fundingLightning?: boolean;
		coinSelectPreference?: ECoinSelectPreference;
	} = {}): Result<TGetTotalFeeObj> {
		return this.transaction.getTotalFeeObj({
			satsPerByte,
			message,
			transaction,
			fundingLightning,
			coinSelectPreference
		});
	}

	/**
	 * Serializes send, sendMany, sendMax, createSignedTransaction, buildPsbt,
	 * sweepPrivateKey and boost. They share one staged transaction, and the
	 * coins a broadcast spends leave the UTXO set only when it returns. Two
	 * overlapping calls would stage the same coins, and under RBF the later
	 * broadcast replaces the earlier one after both have reported a txid.
	 * Staging a recipient overwrites only its own index, so an overlapping
	 * call with fewer recipients would also pay the other call's trailing
	 * ones (#1464). A sweep or a boost resets the staged transaction on the
	 * way in, wiping whatever a send had staged (#1597).
	 */
	private sendLock: Promise<unknown> = Promise.resolve();

	private runSend<T>(fn: () => Promise<T>): Promise<T> {
		const run = this.sendLock.then(fn, fn);
		this.sendLock = run.catch(() => undefined);
		return run;
	}

	/**
	 * Runs fn under the send lock, for a caller whose send is more than one
	 * call: reading what it staged, broadcasting the hex, resetting the staged
	 * transaction. fn gets send, sendMax, createSignedTransaction and
	 * buildPsbt without the queue, since fn already holds the lock. Once fn
	 * settles the lock is gone, so each of them returns an Err from then on
	 * instead of staging on the shared transaction unlocked (#1638). The
	 * wallet's own send methods, and switchNetwork, called from fn, wait on
	 * the lock fn holds and never settle.
	 */
	public withSendLock<T>(
		fn: (
			locked: Pick<
				Wallet,
				'send' | 'sendMax' | 'createSignedTransaction' | 'buildPsbt'
			>
		) => Promise<T>
	): Promise<T> {
		return this.runSend(async () => {
			let settled = false;
			const guard =
				<A, R>(run: (args: A) => Promise<Result<R>>) =>
				async (args: A): Promise<Result<R>> =>
					settled
						? err('withSendLock session used after it settled')
						: run(args);
			try {
				return await fn({
					send: guard(({ address, amount, message = '', ...options }) =>
						this.sendManyLocked({
							txs: [{ address, amount, message }],
							...options
						})
					),
					sendMax: guard((options) => this.sendMaxLocked(options)),
					createSignedTransaction: guard((args) =>
						this.createSignedTransactionLocked(args)
					),
					buildPsbt: guard((args) => this.buildPsbtLocked(args))
				});
			} finally {
				settled = true;
			}
		});
	}

	/**
	 * Sets up, signs and broadcasts a transaction to multiple outputs.
	 * @param {ISendTx[]} txs
	 * @param {number} [satsPerByte]
	 * @param {boolean} [rbf]
	 * @param {boolean} [broadcast]
	 * @param {boolean} [shuffleOutputs]
	 * @returns {Promise<Result<string>>} The txid, or the signed hex when
	 * broadcast is false.
	 */
	public async sendMany(params: {
		txs: ISendTx[];
		satsPerByte?: number;
		rbf?: boolean;
		/**
		 * @deprecated Use createSignedTransaction to build without
		 * broadcasting. Removed in the next major release.
		 */
		broadcast?: boolean;
		shuffleOutputs?: boolean;
	}): Promise<Result<string>> {
		// Copied now so a caller reusing the options object cannot retarget a
		// send that is still queued.
		const options = { ...params };
		return this.runSend(() => this.sendManyLocked(options));
	}

	private async sendManyLocked({
		txs = [],
		satsPerByte = this.feeEstimates.normal,
		rbf,
		broadcast = true,
		shuffleOutputs = true
	}: Parameters<Wallet['sendMany']>[0]): Promise<Result<string>> {
		if (this._multisig) return err(new MultisigSpendError());
		if (this.isWatchOnly) return err(new WatchOnlySigningError());
		if (!this._data.utxos.length) {
			return err(this.noUtxosError());
		}
		// The staged send is a per-call working area, held only in memory. It
		// starts empty, so nothing an earlier call staged rides along (#1002),
		// and stays readable (fee, inputs) until the next call resets it.
		await this.resetSendTransaction();
		const setupTransactionRes = await this.transaction.setupTransaction({
			rbf
		});
		if (setupTransactionRes.isErr()) {
			return err(setupTransactionRes.error);
		}

		if (!Array.isArray(txs)) txs = [txs];

		const shuffledTxs = shuffleOutputs ? shuffleArray(txs) : txs;
		let index = 0;
		for (const tx of shuffledTxs) {
			const updateSendTransactionRes = this.transaction.updateSendTransaction({
				transaction: {
					label: tx.message,
					outputs: [{ address: tx.address, value: tx.amount, index }]
				}
			});
			if (updateSendTransactionRes.isErr())
				return err(updateSendTransactionRes.error);
			index++;
		}

		const updateFeeRes = this.transaction.updateFee({ satsPerByte });
		if (updateFeeRes.isErr()) {
			const { code } = updateFeeRes.error;
			if (
				code === EWalletErrorCode.FEE_EXCEEDS_HALF_INPUTS ||
				code === EWalletErrorCode.FEE_EXCEEDS_HALF_OUTPUTS
			) {
				const feeInfo = this.getFeeInfo({ satsPerByte: 1 });
				if (feeInfo.isOk()) {
					return err(
						code,
						`Fee is too high. The maximum fee for this transaction is ${feeInfo.value.maxSatPerByte}`,
						updateFeeRes.error
					);
				}
			}
			// The fee probe above only refines the message. Either way the fee
			// was never updated, so never fall through to build and broadcast.
			return err(updateFeeRes.error);
		}

		// updateFee priced only the coins the wallet's coinSelectPreference
		// selects, so build from those coins. Every staged UTXO would pay that
		// smaller transaction's fee at a fraction of the requested rate.
		const createRes = await this.transaction.createTransaction({
			shuffleOutputs,
			runCoinSelect: true
		});
		if (createRes.isErr()) return err(createRes.error);
		const hex = createRes.value.hex;
		if (broadcast) {
			const broadcastRes = await this.electrum.broadcastTransaction({
				rawTx: hex
			});
			if (broadcastRes.isErr()) return err(broadcastRes.error);
			return ok(broadcastRes.value);
		}
		return this.unfrozenSignedHex(hex);
	}

	/**
	 * Returns the signed hex of an unbroadcast send unless it spends a frozen
	 * coin. createTransaction checked for frozen inputs before it signed, and
	 * a freeze can complete while the signing and createTransaction's return
	 * are awaited. Callers run this with no await between it and their
	 * return.
	 * @param {string} hex
	 * @returns {Result<string>}
	 */
	private unfrozenSignedHex(hex: string): Result<string> {
		for (const { hash, index } of bitcoin.Transaction.fromHex(hex).ins) {
			const txid = Buffer.from(hash).reverse().toString('hex');
			if (this.isUtxoFrozen({ txid, vout: index })) {
				return err(`Staged input ${txid}:${index} is frozen.`);
			}
		}
		return ok(hex);
	}

	/**
	 * Sends the maximum amount of sats to a given address at the specified satsPerByte.
	 * @param {string} address
	 * @param {number} satsPerByte
	 * @param [rbf]
	 * @param {boolean} [broadcast]
	 * @returns {Promise<Result<string>>} The txid, or the signed hex when
	 * broadcast is false.
	 */
	public async sendMax(
		params: {
			address?: string;
			satsPerByte?: number;
			rbf?: boolean;
			/**
			 * @deprecated Use createSignedTransaction with max to build
			 * without broadcasting. Removed in the next major release.
			 */
			broadcast?: boolean;
		} = {}
	): Promise<Result<string>> {
		const options = { ...params };
		return this.runSend(() => this.sendMaxLocked(options));
	}

	private async sendMaxLocked({
		address,
		satsPerByte,
		rbf = false,
		broadcast = true
	}: Parameters<Wallet['sendMax']>[0] = {}): Promise<Result<string>> {
		if (this._multisig) return err(new MultisigSpendError());
		if (this.isWatchOnly) return err(new WatchOnlySigningError());
		if (!this._data.utxos.length) {
			return err(this.noUtxosError());
		}
		// Same working-area rule as sendMany: empty on entry, readable until
		// the next call.
		await this.resetSendTransaction();
		// transaction.sendMax only stages rbf when it does the setup itself,
		// which it skips once inputs are staged here.
		const setupTransactionRes = await this.transaction.setupTransaction({
			rbf
		});
		if (setupTransactionRes.isErr()) {
			return err(setupTransactionRes.error);
		}
		const sendMaxRes = await this.transaction.sendMax({
			address,
			satsPerByte,
			rbf
		});

		if (sendMaxRes.isErr()) {
			return err(sendMaxRes.error);
		}

		const createRes = await this.transaction.createTransaction({
			shuffleOutputs: true
		});
		if (createRes.isErr()) return err(createRes.error);
		const hex = createRes.value.hex;
		if (broadcast) {
			const broadcastRes = await this.electrum.broadcastTransaction({
				rawTx: hex
			});
			if (broadcastRes.isErr()) return err(broadcastRes.error);
			return ok(broadcastRes.value);
		}
		return this.unfrozenSignedHex(hex);
	}

	/**
	 * Sets up, signs and broadcasts a transaction to a single output/recipient.
	 * @async
	 * @param {string} address
	 * @param {number} amount
	 * @param {string} [message]
	 * @param {number} [satsPerByte]
	 * @param {boolean} [rbf]
	 * @param {boolean} [broadcast]
	 * @param {boolean} [shuffleOutputs]
	 * @returns {Promise<Result<string>>} The txid, or the signed hex when
	 * broadcast is false.
	 */
	public async send({
		address,
		amount,
		message = '',
		satsPerByte = this.feeEstimates.normal,
		rbf,
		broadcast = true,
		shuffleOutputs = true
	}: {
		address: string;
		amount: number; // sats
		message?: string;
		satsPerByte?: number;
		rbf?: boolean;
		/**
		 * @deprecated Use createSignedTransaction to build without
		 * broadcasting. Removed in the next major release.
		 */
		broadcast?: boolean;
		shuffleOutputs?: boolean;
	}): Promise<Result<string>> {
		return await this.sendMany({
			txs: [{ address, amount, message }],
			satsPerByte,
			rbf,
			broadcast,
			shuffleOutputs
		});
	}

	/**
	 * Builds and signs a transaction without broadcasting it, through the
	 * same setup, coin selection and fee logic as send, sendMany and sendMax.
	 * Pass txs, or address and amount, to pay; pass max and address to spend
	 * every unfrozen coin. Broadcast the hex with broadcastTransaction. What
	 * was staged (fee, inputs) stays readable until the next send resets it.
	 * @param {ICreateSignedTransactionArgs} args
	 * @returns {Promise<Result<ISignedTransaction>>}
	 */
	public async createSignedTransaction(
		args: ICreateSignedTransactionArgs
	): Promise<Result<ISignedTransaction>> {
		const options = { ...args };
		return this.runSend(() => this.createSignedTransactionLocked(options));
	}

	private async createSignedTransactionLocked({
		max = false,
		txs,
		address,
		amount,
		message = '',
		...options
	}: ICreateSignedTransactionArgs): Promise<Result<ISignedTransaction>> {
		let signed: Result<string>;
		if (max) {
			if (txs?.length || amount !== undefined) {
				return err('max spends every unfrozen coin: pass no amount or txs.');
			}
			if (!address) return err('max needs the address to send to.');
			signed = await this.sendMaxLocked({
				address,
				satsPerByte: options.satsPerByte,
				rbf: options.rbf,
				broadcast: false
			});
		} else {
			let sendTxs: ISendTx[] = txs ?? [];
			if (!sendTxs.length) {
				if (!address || !amount) {
					return err('No outputs provided. Specify txs or address and amount.');
				}
				sendTxs = [{ address, amount, message }];
			}
			signed = await this.sendManyLocked({
				txs: sendTxs,
				...options,
				broadcast: false
			});
		}
		if (signed.isErr()) return err(signed.error);
		return ok({
			txHex: signed.value,
			txid: bitcoin.Transaction.fromHex(signed.value).getId()
		});
	}

	/**
	 * Builds an UNSIGNED PSBT for an external signer (e.g. a hardware wallet).
	 * Runs the same setup, coin selection and fee logic as send/sendMany but
	 * stops before signing. Each input carries witnessUtxo (nonWitnessUtxo for
	 * legacy p2pkh), redeemScript for p2sh-p2wpkh, tapInternalKey for p2tr and
	 * bip32Derivation/tapBip32Derivation metadata. Works on both full and
	 * watch-only wallets.
	 * @param {IBuildPsbtArgs} args
	 * @returns {Promise<Result<IBuildPsbtResponse>>}
	 */
	public async buildPsbt(
		args: IBuildPsbtArgs
	): Promise<Result<IBuildPsbtResponse>> {
		const options = { ...args };
		return this.runSend(() => this.buildPsbtLocked(options));
	}

	private async buildPsbtLocked({
		txs,
		address,
		amount,
		message = '',
		satsPerByte = this.feeEstimates.normal,
		rbf = false,
		shuffleOutputs = true
	}: IBuildPsbtArgs): Promise<Result<IBuildPsbtResponse>> {
		let psbt: bitcoin.Psbt;
		let response: IBuildPsbtResponse;
		try {
			let sendTxs: ISendTx[] = txs ?? [];
			if (!sendTxs.length) {
				if (!address || !amount) {
					return err('No outputs provided. Specify txs or address and amount.');
				}
				sendTxs = [{ address, amount, message }];
			}
			if (!this._data.utxos.length) {
				return err(this.noUtxosError());
			}
			await this.resetSendTransaction();
			const setupTransactionRes = await this.transaction.setupTransaction({
				rbf,
				satsPerByte
			});
			if (setupTransactionRes.isErr()) {
				return err(setupTransactionRes.error);
			}
			let index = 0;
			for (const tx of sendTxs) {
				const updateSendTransactionRes = this.transaction.updateSendTransaction(
					{
						transaction: {
							label: tx.message,
							outputs: [{ address: tx.address, value: tx.amount, index }]
						}
					}
				);
				if (updateSendTransactionRes.isErr()) {
					return err(updateSendTransactionRes.error);
				}
				index++;
			}
			const updateFeeRes = this.transaction.updateFee({ satsPerByte });
			if (updateFeeRes.isErr()) return err(updateFeeRes.error);
			// updateFee priced only the coins the wallet's coinSelectPreference
			// selects, so build from those coins, as sendMany does.
			const staged = this.transaction.data;
			const coinSelectRes = this.transaction.autoCoinSelect({
				inputs: staged.inputs,
				outputs: staged.outputs,
				satsPerByte: staged.satsPerByte,
				changeAddress: staged.changeAddress,
				message: staged.message,
				coinSelectPreference: this.coinSelectPreference
			});
			if (coinSelectRes.isErr()) return err(coinSelectRes.error);
			// A local copy, not applyAutoCoinSelect: narrowing the shared staged
			// inputs would shrink the pool a concurrent build is still pricing,
			// and that build could restage the shared copy while this one awaits.
			const txData = { ...staged, inputs: coinSelectRes.value.inputs };
			const psbtRes = await this.transaction.createUnsignedPsbt({
				transactionData: txData,
				shuffleOutputs
			});
			if (psbtRes.isErr()) return err(psbtRes.error);
			psbt = psbtRes.value;
			const inputValue = this.transaction.getTransactionInputValue({
				inputs: txData.inputs
			});
			const outputValue = psbt.txOutputs.reduce((acc, o) => acc + o.value, 0);
			const fee = inputValue - outputValue;
			// The fee was computed as byteCount * satsPerByte by updateFee, so the
			// byte count it used is recoverable from the fee itself.
			const effectiveSatsPerByte = txData.satsPerByte || satsPerByte;
			const vsizeEstimate =
				effectiveSatsPerByte > 0 ? Math.round(fee / effectiveSatsPerByte) : 0;
			const network = this.getBitcoinNetwork();
			const outputs = psbt.txOutputs.map((output, i) => {
				let outputAddress: string | undefined = output.address;
				if (!outputAddress) {
					try {
						outputAddress = bitcoin.address.fromOutputScript(
							output.script,
							network
						);
					} catch {
						outputAddress = undefined;
					}
				}
				return { address: outputAddress, value: output.value, index: i };
			});
			const inputs = txData.inputs.map((input) => ({
				tx_hash: input.tx_hash,
				tx_pos: input.tx_pos,
				address: input.address,
				value: input.value,
				path: input.path
			}));
			response = {
				psbtBase64: psbt.toBase64(),
				fee,
				vsizeEstimate,
				satsPerByte: effectiveSatsPerByte,
				inputs,
				outputs
			};
		} catch (e) {
			return err(e);
		}
		// createUnsignedPsbt checked for frozen inputs before its return was
		// awaited, and a freeze can complete during that await. No await may
		// sit between this check and return.
		for (const { hash, index } of psbt.txInputs) {
			const txid = Buffer.from(hash).reverse().toString('hex');
			if (this.isUtxoFrozen({ txid, vout: index })) {
				return err(`Staged input ${txid}:${index} is frozen.`);
			}
		}
		this._rememberBuiltPsbt(psbt);
		return ok(response);
	}

	/**
	 * Imports an externally signed PSBT, validates that EVERY input carries a
	 * valid signature, finalizes and extracts the transaction WITHOUT
	 * broadcasting it. Broadcast separately via broadcastTransaction.
	 * The PSBT must spend the same inputs to the same outputs as one this
	 * wallet's buildPsbt returned, or as unsignedPsbtBase64 when given (a PSBT
	 * built by another instance, e.g. a multisig cosigner). Inputs the signer
	 * already finalized are refused, since their signatures cannot be checked.
	 * Multisig (P2WSH m-of-n witnessScript) inputs finalize only when at
	 * least m VALID partial signatures from script keys are present; below
	 * the threshold the error names how many signatures it has and needs.
	 * Errs when an input spends a previous output that disagrees with its
	 * witnessUtxo or this wallet's UTXO, since cosigners with no record of
	 * the coin can only check the PSBT against itself.
	 * @param {string} psbtBase64
	 * @param {string} [unsignedPsbtBase64] the PSBT buildPsbt returned
	 * @returns {Result<IImportSignedPsbtResponse>}
	 */
	public importSignedPsbt(
		psbtBase64: string,
		unsignedPsbtBase64?: string
	): Result<IImportSignedPsbtResponse> {
		try {
			if (!psbtBase64) return err('No PSBT provided.');
			const network = this.getBitcoinNetwork();
			const psbt = bitcoin.Psbt.fromBase64(psbtBase64, { network });
			if (psbt.inputCount === 0) return err('PSBT has no inputs.');
			const buildRes = this._checkAgainstBuild(psbt, unsignedPsbtBase64);
			if (buildRes.isErr()) return err(buildRes.error);
			for (let i = 0; i < psbt.inputCount; i++) {
				const prevOutCheck = this._checkPsbtPrevOut(psbt, i);
				if (prevOutCheck.isErr()) return err(prevOutCheck.error);
				const input = psbt.data.inputs[i];
				if (input.finalScriptSig || input.finalScriptWitness) {
					return err(
						`Input ${i} is already finalized, so its signature cannot be checked. Import the PSBT before it is finalized.`
					);
				}
				const hasSignature =
					(input.partialSig?.length ?? 0) > 0 ||
					!!input.tapKeySig ||
					(input.tapScriptSig?.length ?? 0) > 0;
				if (!hasSignature) {
					return err(`Input ${i} is missing a signature.`);
				}
				const multisigCheck = this._enforceMultisigThreshold(psbt, i);
				if (multisigCheck.isErr()) return err(multisigCheck.error);
				let valid = false;
				try {
					valid = psbt.validateSignaturesOfInput(i, validatePsbtSignature);
				} catch (e) {
					return err(
						`Unable to validate the signature for input ${i}: ${
							e instanceof Error ? e.message : String(e)
						}`
					);
				}
				if (!valid) return err(`Input ${i} has an invalid signature.`);
				psbt.finalizeInput(i);
			}
			const tx = psbt.extractTransaction();
			return ok({ txHex: tx.toHex(), txid: tx.getId() });
		} catch (e) {
			return err(e);
		}
	}

	/**
	 * Refuses a PSBT unless its unsigned transaction (every input outpoint and
	 * sequence, every output script and value) and the previous output each
	 * input claims to spend are those of the build: unsignedPsbtBase64 when
	 * given, otherwise a PSBT this wallet's buildPsbt returned.
	 * @private
	 * @param {bitcoin.Psbt} psbt
	 * @param {string} [unsignedPsbtBase64]
	 * @returns {Result<string>}
	 */
	private _checkAgainstBuild(
		psbt: bitcoin.Psbt,
		unsignedPsbtBase64?: string
	): Result<string> {
		const unsignedTx = psbt.data.getTransaction().toString('hex');
		let built: bitcoin.TxOutput[] | undefined;
		if (unsignedPsbtBase64) {
			const unsigned = bitcoin.Psbt.fromBase64(unsignedPsbtBase64, {
				network: this.getBitcoinNetwork()
			});
			if (unsigned.data.getTransaction().toString('hex') !== unsignedTx) {
				return err(
					'The PSBT does not spend the same inputs to the same outputs as the unsigned PSBT.'
				);
			}
			built = this._psbtPrevouts(unsigned);
		} else {
			built = this._builtPsbts.get(unsignedTx);
			if (!built) {
				return err(
					'The PSBT does not match any this wallet built: its inputs or outputs were changed, or it was built elsewhere (pass the unsigned PSBT to import it).'
				);
			}
		}
		const prevouts = this._psbtPrevouts(psbt);
		for (let i = 0; i < prevouts.length; i++) {
			if (
				!prevouts[i].script.equals(built[i].script) ||
				prevouts[i].value !== built[i].value
			) {
				return err(
					`Input ${i} claims a different previous output than the one built.`
				);
			}
		}
		return ok('The PSBT matches the build.');
	}

	/**
	 * Records the previous outputs of a PSBT buildPsbt is about to return, so
	 * importSignedPsbt can recognise it. Only the newest
	 * MAX_REMEMBERED_PSBT_BUILDS are kept.
	 * @private
	 * @param {bitcoin.Psbt} psbt
	 */
	private _rememberBuiltPsbt(psbt: bitcoin.Psbt): void {
		const unsignedTx = psbt.data.getTransaction().toString('hex');
		this._builtPsbts.delete(unsignedTx);
		this._builtPsbts.set(unsignedTx, this._psbtPrevouts(psbt));
		for (const oldest of this._builtPsbts.keys()) {
			if (this._builtPsbts.size <= MAX_REMEMBERED_PSBT_BUILDS) break;
			this._builtPsbts.delete(oldest);
		}
	}

	/**
	 * The previous output (script and value) each PSBT input spends, from its
	 * witnessUtxo or the output of nonWitnessUtxo the input points at. bitcoinjs
	 * checks segwit v0 signatures against nonWitnessUtxo when present and
	 * taproot ones against witnessUtxo, so an input carrying both is refused
	 * unless they agree. Throws when an input carries neither, its
	 * nonWitnessUtxo is another transaction, or the two disagree.
	 * @private
	 * @param {bitcoin.Psbt} psbt
	 * @returns {bitcoin.TxOutput[]}
	 */
	private _psbtPrevouts(psbt: bitcoin.Psbt): bitcoin.TxOutput[] {
		return psbt.txInputs.map((txInput, i) => {
			const { witnessUtxo, nonWitnessUtxo } = psbt.data.inputs[i];
			let prevOut: bitcoin.TxOutput | undefined = witnessUtxo;
			if (nonWitnessUtxo) {
				const prevTx = bitcoin.Transaction.fromBuffer(nonWitnessUtxo);
				const out = prevTx.getHash().equals(txInput.hash)
					? prevTx.outs[txInput.index]
					: undefined;
				if (!out) {
					throw new Error(`Input ${i} does not carry the output it spends.`);
				}
				if (
					witnessUtxo &&
					(!witnessUtxo.script.equals(out.script) ||
						witnessUtxo.value !== out.value)
				) {
					throw new Error(
						`Input ${i} carries two different records of the output it spends.`
					);
				}
				prevOut = out;
			}
			if (!prevOut) {
				throw new Error(`Input ${i} does not carry the output it spends.`);
			}
			return { script: prevOut.script, value: prevOut.value };
		});
	}

	/**
	 * Threshold gate for multisig PSBT inputs. When input i carries an m-of-n
	 * OP_CHECKMULTISIG witnessScript, this verifies (fail-closed):
	 * - the witnessUtxo commits to that witnessScript (P2WSH match),
	 * - every partial signature comes from a key IN the script,
	 * - at least m distinct script keys signed (else err naming have/need).
	 * Extra signatures beyond m (all still validated by the caller) are
	 * trimmed in script-key order so the finalizer can build the witness.
	 * Non-multisig inputs pass through untouched.
	 * @private
	 * @param {bitcoin.Psbt} psbt
	 * @param {number} i
	 * @returns {Result<string>}
	 */
	private _enforceMultisigThreshold(
		psbt: bitcoin.Psbt,
		i: number
	): Result<string> {
		const input = psbt.data.inputs[i];
		const witnessScript = input.witnessScript;
		if (!witnessScript) return ok('Not a multisig input.');
		let m: number | undefined;
		let pubkeys: Buffer[] | undefined;
		try {
			const p2ms = bitcoin.payments.p2ms({ output: witnessScript });
			m = p2ms.m;
			pubkeys = p2ms.pubkeys;
		} catch {
			return ok('Not a multisig witnessScript.');
		}
		if (!m || !pubkeys?.length) return ok('Not a multisig witnessScript.');
		const p2wsh = bitcoin.payments.p2wsh({
			redeem: { output: witnessScript }
		});
		if (
			!input.witnessUtxo ||
			!p2wsh.output ||
			!input.witnessUtxo.script.equals(p2wsh.output)
		) {
			return err(
				`Input ${i}: witnessScript does not match the witnessUtxo script.`
			);
		}
		const partials = input.partialSig ?? [];
		for (const ps of partials) {
			if (!pubkeys.some((pk) => pk.equals(ps.pubkey))) {
				return err(
					`Input ${i} carries a signature from a key that is not in the multisig script.`
				);
			}
		}
		const signedKeys = new Set(partials.map((ps) => ps.pubkey.toString('hex')));
		const have = signedKeys.size;
		if (have < m) {
			return err(
				`Input ${i} is below the multisig threshold: have ${have} signature(s), need ${m}.`
			);
		}
		if (have > m) {
			// Keep the first m signatures in script-key order; the multisig
			// finalizer requires exactly m.
			const keep: typeof partials = [];
			for (const pk of pubkeys) {
				if (keep.length >= m) break;
				const ps = partials.find((p) => p.pubkey.equals(pk));
				if (ps) keep.push(ps);
			}
			input.partialSig = keep;
		}
		return ok('Multisig threshold satisfied.');
	}

	/**
	 * Adds OUR partial signature(s) to a PSBT without finalizing it (multisig
	 * cosigner flow). Inputs are matched through their bip32Derivation
	 * entries: any entry whose pubkey equals the key this wallet derives at
	 * that path gets signed. Inputs we already signed are skipped. Errs when
	 * an input we would sign spends a previous output that disagrees with its
	 * witnessUtxo or this wallet's UTXO. Requires the mnemonic; watch-only
	 * wallets get the typed WatchOnlySigningError.
	 * @param {string} psbtBase64
	 * @returns {Result<string>} The PSBT (base64) including our signatures.
	 */
	public signPsbtWithOurKey(psbtBase64: string): Result<string> {
		try {
			if (!this._root) return err(new WatchOnlySigningError());
			if (!psbtBase64) return err('No PSBT provided.');
			const network = this.getBitcoinNetwork();
			const psbt = bitcoin.Psbt.fromBase64(psbtBase64, { network });
			if (psbt.inputCount === 0) return err('PSBT has no inputs.');
			let matched = 0;
			for (let i = 0; i < psbt.inputCount; i++) {
				const input = psbt.data.inputs[i];
				if (input.finalScriptSig || input.finalScriptWitness) continue;
				for (const derivation of input.bip32Derivation ?? []) {
					let keyPair: BIP32Interface;
					try {
						keyPair = this._deriveCached(this._root, derivation.path);
					} catch {
						continue;
					}
					if (!keyPair.publicKey.equals(derivation.pubkey)) continue;
					matched++;
					const alreadySigned = (input.partialSig ?? []).some((ps) =>
						ps.pubkey.equals(keyPair.publicKey)
					);
					if (!alreadySigned) {
						const prevOutCheck = this._checkPsbtPrevOut(psbt, i);
						if (prevOutCheck.isErr()) return err(prevOutCheck.error);
						psbt.signInput(i, keyPair);
					}
					break;
				}
			}
			if (matched === 0) {
				return err(
					'No PSBT input carries a bip32Derivation this wallet can sign for.'
				);
			}
			return ok(psbt.toBase64());
		} catch (e) {
			return err(e);
		}
	}

	/**
	 * Refuses input i unless the previous output its signature commits
	 * to agrees with the input's witnessUtxo and with this wallet's record of
	 * the coin. bitcoinjs signs segwit v0 and legacy inputs over the output in
	 * nonWitnessUtxo when present, while buildPsbt priced the fee from the
	 * server-reported value (also written to witnessUtxo). A real previous
	 * transaction added later for an under-reported coin would otherwise get
	 * a valid signature that pays the difference as fee. A cosigner that has
	 * no record of the coin still checks witnessUtxo.
	 * @private
	 * @param {bitcoin.Psbt} psbt
	 * @param {number} i
	 * @returns {Result<string>}
	 */
	private _checkPsbtPrevOut(psbt: bitcoin.Psbt, i: number): Result<string> {
		const { witnessUtxo, nonWitnessUtxo } = psbt.data.inputs[i];
		const { hash, index } = psbt.txInputs[i];
		const txid = Buffer.from(hash).reverse().toString('hex');
		const outpoint = `${txid}:${index}`;
		let prevOut: bitcoin.TxOutput | undefined = witnessUtxo;
		if (nonWitnessUtxo) {
			const prevTx = bitcoin.Transaction.fromBuffer(nonWitnessUtxo);
			prevOut = prevTx.getHash().equals(hash) ? prevTx.outs[index] : undefined;
			if (!prevOut) {
				return err(
					`Input ${i}: nonWitnessUtxo is not the transaction holding ${outpoint}.`
				);
			}
		}
		if (!prevOut) return err(`Input ${i} does not carry the output it spends.`);
		const records: { source: string; script: Buffer; value: number }[] = [];
		if (witnessUtxo) {
			records.push({ source: 'its witnessUtxo', ...witnessUtxo });
		}
		const utxo = this._data.utxos.find(
			(u) => u.tx_hash.toLowerCase() === txid && u.tx_pos === index
		);
		if (utxo) {
			records.push({
				source: 'this wallet',
				script: bitcoin.address.toOutputScript(
					utxo.address,
					this.getBitcoinNetwork()
				),
				value: utxo.value
			});
		}
		for (const record of records) {
			if (!prevOut.script.equals(record.script)) {
				return err(
					`Input ${i}: ${outpoint} pays a different script than ${record.source} records.`
				);
			}
			if (prevOut.value !== record.value) {
				return err(
					`Input ${i}: ${outpoint} holds ${prevOut.value} sats, not the ${record.value} ${record.source} records.`
				);
			}
		}
		return ok('Previous output matches.');
	}

	/**
	 * Combines multiple partially signed copies of the same PSBT (multi-party
	 * signing flows) into one.
	 * @param {string[]} psbts base64-encoded PSBTs.
	 * @returns {Result<string>} The combined PSBT in base64.
	 */
	public combinePsbts(psbts: string[]): Result<string> {
		try {
			if (!psbts || psbts.length < 2) {
				return err('Provide at least two PSBTs to combine.');
			}
			const network = this.getBitcoinNetwork();
			const parsed = psbts.map((psbtBase64) =>
				bitcoin.Psbt.fromBase64(psbtBase64, { network })
			);
			const [base, ...rest] = parsed;
			base.combine(...rest);
			return ok(base.toBase64());
		} catch (e) {
			return err(e);
		}
	}

	/**
	 * Broadcasts a raw transaction via Electrum and returns the txid.
	 * @param {string} txHex
	 * @returns {Promise<Result<string>>}
	 */
	public async broadcastTransaction(txHex: string): Promise<Result<string>> {
		if (!txHex) return err('No transaction hex provided.');
		return await this.electrum.broadcastTransaction({
			rawTx: txHex,
			subscribeToOutputAddress: false
		});
	}

	/**
	 * Returns the address from a provided script hash in storage.
	 * @param {string} scriptHash
	 * @returns {IAddress | undefined}
	 */
	public getAddressFromScriptHash(scriptHash: string): IAddress | undefined {
		return this._getAddressLookup().byScriptHash.get(scriptHash);
	}

	/**
	 * Whether the address is one of this wallet's stored change addresses.
	 * @param {string} address
	 * @returns {boolean}
	 */
	public isChangeAddress(address: string): boolean {
		return this._getAddressLookup().changeAddresses.has(address);
	}

	/**
	 * The index of every address stored in `data`, rebuilt only when one of
	 * its per-type maps has been replaced since the last build.
	 * @private
	 * @param {IWalletData} [data]
	 */
	private _getAddressLookup(data: IWalletData = this._data): TAddressLookup {
		const types = Object.values(EAddressType);
		const maps = [
			...types.map((type) => data.addresses[type]),
			...types.map((type) => data.changeAddresses[type])
		];
		const cached = this._addressLookup;
		if (cached && maps.every((map, i) => map === cached.maps[i])) {
			return cached;
		}
		const lookup: TAddressLookup = {
			maps,
			byScriptHash: new Map(),
			addresses: new Set(),
			changeAddresses: new Set()
		};
		maps.forEach((map, i) => {
			const change = i >= types.length;
			Object.values(map ?? {}).forEach((record) => {
				if (!lookup.byScriptHash.has(record.scriptHash)) {
					lookup.byScriptHash.set(record.scriptHash, record);
				}
				lookup.addresses.add(record.address);
				if (change) lookup.changeAddresses.add(record.address);
			});
		});
		this._addressLookup = lookup;
		return lookup;
	}

	/**
	 * Will ensure that both address and change address indexes are set at index 0.
	 * Will also generate and store address and changeAddress at index 0.
	 * @private
	 * @async
	 * @returns {Promise<Result<string>>}
	 */
	private async setZeroIndexAddresses(): Promise<Result<string>> {
		const currentWallet = this._data;
		// switchNetwork replaces the Electrum instance along with the data. An
		// address derived before it is for the network the wallet left, and an
		// index read before it is that network's, so neither is written into
		// the data that replaced it (#1636).
		const electrum = this.electrum;
		let saveAddressIndexes = false;
		let saveChangeAddressIndexes = false;

		await Promise.all(
			this.addressTypesToMonitor.map(async (addressType) => {
				const addressIndex = currentWallet.addressIndex[addressType];
				const changeAddressIndex =
					currentWallet.changeAddressIndex[addressType];

				if (addressIndex?.index < 0) {
					await this.updateAddressIndex(addressType, false, electrum);
					saveAddressIndexes = true;
				}
				if (changeAddressIndex?.index < 0) {
					await this.updateAddressIndex(addressType, true, electrum);
					saveChangeAddressIndexes = true;
				}
			})
		);
		if (this.electrum !== electrum) {
			return err(
				'The wallet switched networks while the zero index addresses were set.'
			);
		}

		if (saveAddressIndexes) {
			await Promise.all([
				this.saveReceiveIndex(),
				this.saveAddressMap('addresses')
			]);
		}
		if (saveChangeAddressIndexes) {
			await Promise.all([
				this.saveWalletData(
					'changeAddressIndex',
					this._data.changeAddressIndex
				),
				this.saveAddressMap('changeAddresses')
			]);
		}

		return ok('Set Zero Index Addresses.');
	}

	/**
	 * Updates the address index for a given address type.
	 * @private
	 * @async
	 * @param {EAddressType} addressType
	 * @param {boolean} isChangeAddress
	 * @param {Electrum} electrum The instance live when the caller read the
	 * index. Nothing is written once the wallet has switched away from it.
	 * @param {number} [index]
	 * @returns {Promise<void>}
	 */
	private async updateAddressIndex(
		addressType: EAddressType,
		isChangeAddress: boolean,
		electrum: Electrum,
		index = 0
	): Promise<void> {
		if (this.electrum !== electrum) return;
		const address = await this.generateAddresses({
			addressAmount: isChangeAddress ? 0 : 1,
			addressIndex: index,
			changeAddressAmount: isChangeAddress ? 1 : 0,
			changeAddressIndex: index,
			addressType
		});
		if (this.electrum !== electrum) return;
		const indexToUpdate = isChangeAddress
			? 'changeAddressIndex'
			: 'addressIndex';
		if (address.isOk()) {
			const key = isChangeAddress ? 'changeAddresses' : 'addresses';
			const next = address.value[key][Object.keys(address.value[key])[0]];
			if (isChangeAddress) {
				this._data.changeAddressIndex[addressType] = next;
			} else {
				this.moveReceiveIndex(addressType, next);
			}
		}
		// Ensure we have addresses to pull from.
		let addresses = {};
		if (indexToUpdate === 'addressIndex') {
			addresses = this._data.addresses[addressType];
		} else {
			addresses = this._data.changeAddresses[addressType];
		}
		if (!Object.keys(addresses).length) {
			await this.addAddresses({
				addressAmount:
					indexToUpdate === 'addressIndex' ? this.gapLimitOptions.lookAhead : 0,
				addressIndex: index,
				changeAddressAmount:
					indexToUpdate === 'changeAddressIndex'
						? this.gapLimitOptions.lookAheadChange
						: 0,
				changeAddressIndex: index,
				addressType,
				saveAddresses: false
			});
		}
	}

	/**
	 * Returns current address index information.
	 * @returns {TAddressIndexInfo}
	 */
	public getAddressIndexInfo(): TAddressIndexInfo {
		const addressType = this.addressType;
		const currentWallet = this._data;
		const addressIndex = currentWallet.addressIndex[addressType];
		const changeAddressIndex = currentWallet.addressIndex[addressType];
		const lastUsedAddressIndex =
			currentWallet.lastUsedAddressIndex[addressType];
		const lastUsedChangeAddressIndex =
			currentWallet.lastUsedChangeAddressIndex[addressType];
		return {
			addressIndex,
			changeAddressIndex,
			lastUsedAddressIndex,
			lastUsedChangeAddressIndex
		};
	}

	/**
	 * Returns the next available receive address.
	 * @param {EAddressType} [addressType]
	 * @returns {Promise<Result<string>>}
	 */
	getReceiveAddress = async ({
		addressType = this.addressType
	}: {
		addressType?: EAddressType;
	}): Promise<Result<string>> => {
		try {
			const wallet = this._data;
			const addressIndex = wallet.addressIndex;
			if (addressIndex[addressType].address) {
				const saved = await this.savedReceiveAddress(addressType);
				if (saved.isErr()) return err(saved.error);
				return ok(saved.value.address);
			}
			const addresses = wallet?.addresses[addressType];

			// Check if addresses were generated, but the index has not been set yet.
			if (
				Object.keys(addresses).length > 0 &&
				addressIndex[addressType].index < 0
			) {
				// Grab and return the address at index 0.
				const address = Object.values(addresses).find(
					({ index }) => index === 0
				);
				if (address) {
					return ok(address.address);
				}
			}
			// Fallback to generating a new receive address on the fly.
			const generatedAddress = await this.generateNewReceiveAddress({
				addressType
			});
			if (generatedAddress.isOk()) {
				return ok(generatedAddress.value.address);
			} else {
				this.logger.warn(generatedAddress.error.message);
			}
			return err('No receive address available.');
		} catch (e) {
			return err(e);
		}
	};

	/**
	 * Asks Electrum for what a replace-by-fee transaction for the given
	 * 0-conf, RBF-enabled transaction needs.
	 * @param {string} txid
	 * @returns {Promise<Result<IRbfData>>}
	 */
	public async fetchRbfData({
		txid
	}: {
		txid: string;
	}): Promise<Result<IRbfData>> {
		const txResponse = await this.electrum.getTransactions({
			txHashes: [{ tx_hash: txid }]
		});
		if (txResponse.isErr()) {
			return err(txResponse.error);
		}
		const txData = txResponse.value.data;
		// canBoost only reads the height stored at the last refresh. A replacement
		// for a transaction that has since confirmed is rejected by every node.
		if ((txData[0]?.result?.confirmations ?? 0) > 0) {
			return err('Transaction is already confirmed. Unable to RBF.');
		}

		const ownScriptHashes = this._getAddressLookup().byScriptHash;

		let changeAddressData: IOutput = {
			address: '',
			value: 0,
			index: 0
		};
		const inputs: IUtxo[] = [];
		let address = '';
		let scriptHash = '';
		let path = '';
		let value = 0;
		const addressType = EAddressType.p2wpkh;
		const outputs: IOutput[] = [];
		const messages: Buffer[] = [];
		let inputTotal = 0;
		let outputTotal = 0;
		let fee = 0;

		const insAndOuts = await Promise.all(
			txData.map(({ result }) => {
				const vin = result.vin ?? [];
				const vout = result.vout ?? [];
				return { vins: vin, vouts: vout };
			})
		);
		const { vins, vouts } = insAndOuts[0];
		// Every parent in one lookup rather than a round trip per input. Answers
		// are keyed by the txid Electrum tags them with.
		const parentsRes = await this.electrum.getTransactions({
			txHashes: [
				...new Set(vins.flatMap((vin) => ('txid' in vin ? [vin.txid] : [])))
			].map((tx_hash) => ({ tx_hash }))
		});
		if (parentsRes.isErr()) {
			return err(parentsRes.error);
		}
		const parents = new Map(
			parentsRes.value.data.map(({ data, result }) => [data?.tx_hash, result])
		);
		// The original fee is read from the inputs rebuilt here, and the
		// replacement spends only those. An input this wallet cannot sign is
		// refused, because skipping it would understate that fee.
		for (let i = 0; i < vins.length; i++) {
			// A prevout with no address must not inherit the previous input's.
			address = '';
			try {
				const input = vins[i];
				// A coinbase input has no prevout and can never be RBF'd; the
				// union carries it since issue #548, so refuse by name.
				if (!('txid' in input)) {
					return err('Cannot rebuild a coinbase transaction.');
				}
				const txVout = parents.get(input.txid)?.vout?.[input.vout];
				if (!txVout) {
					return err('Failed to get input value. Unable to RBF.');
				}
				if (txVout.scriptPubKey?.address) {
					address = txVout.scriptPubKey.address;
				} else if (
					txVout.scriptPubKey?.addresses &&
					txVout.scriptPubKey.addresses.length
				) {
					address = txVout.scriptPubKey.addresses[0];
				}
				if (!address) {
					return err(
						'Unable to determine the address of an input. Unable to RBF.'
					);
				}
				scriptHash = getScriptHash({ address, network: this._network });
				// Check that we are in possession of this scriptHash.
				const owned = ownScriptHashes.get(scriptHash);
				if (!owned) {
					return err(
						'Transaction spends an input this wallet does not own. Unable to RBF.'
					);
				}
				path = owned.path;
				value = btcToSats(txVout.value);
				const publicKey = owned.publicKey;
				inputs.push({
					tx_hash: input.txid,
					index: input.vout,
					tx_pos: input.vout,
					height: 0,
					address,
					scriptHash,
					path,
					value,
					publicKey
				});
				if (value) {
					inputTotal = inputTotal + value;
				}
			} catch (e) {
				this.logger.error('Failed to get input value.', e);
				return err('Failed to get input value. Unable to RBF.');
			}
		}
		for (let i = 0; i < vouts.length; i++) {
			const vout = vouts[i];
			const voutValue = btcToSats(vout.value);
			address = '';
			if (vout.scriptPubKey?.addresses) {
				address = vout.scriptPubKey.addresses[0];
			} else if (vout.scriptPubKey?.address) {
				address = vout.scriptPubKey.address;
			} else if (vout.scriptPubKey?.asm?.includes('OP_RETURN')) {
				// The replacement rebuilds this output from its message. Pushing it
				// would stage a payment to whichever address was read last.
				// The hex is read because the asm shows a push of up to 4 bytes
				// as a number.
				const [opcode, ...pushes] =
					bitcoin.script.decompile(
						Buffer.from(vout.scriptPubKey.hex ?? '', 'hex')
					) ?? [];
				if (
					opcode !== bitcoin.opcodes.OP_RETURN ||
					!pushes.every(Buffer.isBuffer)
				) {
					return err('Unable to read an OP_RETURN output. Unable to RBF.');
				}
				messages.push(...pushes);
				outputTotal = outputTotal + voutValue;
				continue;
			}
			// The replacement can only pay outputs by address. Skipping this one
			// would turn its payment into change.
			if (!address) {
				return err(
					'Transaction pays an output without an address. Unable to RBF.'
				);
			}
			const changeAddressScriptHash = getScriptHash({
				address,
				network: this._network
			});

			// If the address scripthash matches one of our address scripthashes, add it accordingly. Otherwise, add it as another output.
			if (ownScriptHashes.has(changeAddressScriptHash)) {
				changeAddressData = {
					address,
					value: voutValue,
					index: i
				};
			}
			const index = outputs?.length ?? 0;
			outputs.push({
				address,
				value: voutValue,
				index
			});
			outputTotal = outputTotal + voutValue;
		}

		if (!changeAddressData?.address && outputs.length >= 2) {
			/*
			 * Unable to determine change address.
			 * Performing an RBF could divert funds from the incorrect output.
			 *
			 * It's very possible that this tx sent the max amount of sats to a foreign/unknown address.
			 * Instead of pulling sats from that output to accommodate the higher fee (reducing how much the recipient receives)
			 * suggest a CPFP transaction.
			 */
			return err('Unable to determine change address.');
		}

		// The replacement carries a single message, so any other would be lost.
		if (messages.length > 1) {
			return err(
				'Transaction carries more than one OP_RETURN message. Unable to RBF.'
			);
		}

		// The replacement rebuilds the OP_RETURN from this string as UTF-8, and
		// builds none for a blank message.
		const message = messages[0]?.toString() ?? '';
		if (
			messages.length &&
			(!Buffer.from(message).equals(messages[0]) ||
				!createOpReturnScript(message))
		) {
			return err(
				'Transaction carries an OP_RETURN message the replacement cannot rebuild. Unable to RBF.'
			);
		}

		if (outputTotal > inputTotal) {
			return err('Outputs should not be greater than the inputs.');
		}
		fee = Math.abs(Number(inputTotal - outputTotal));

		return ok({
			changeAddress: changeAddressData.address,
			inputs,
			balance: inputTotal,
			outputs,
			fee,
			message,
			addressType,
			rbf: true
		});
	}

	/**
	 * Deletes a given on-chain transaction by id.
	 * @param {string} txid
	 * @returns {Promise<Result<string>>} Err naming the refused write.
	 */
	async deleteOnChainTransactionById({
		txid
	}: {
		txid: string;
	}): Promise<Result<string>> {
		const transactions = this._data.transactions;
		if (txid in transactions) {
			delete transactions[txid];
		}
		const saved = await this.saveTransactions([txid]);
		// Storage still holds the record, so it must keep the unconfirmed copy
		// that watches it as well, and so must memory, which the next check
		// writes over the stored copy. Without that copy the record is back
		// after a restart and nothing checks it again (#940, #1735).
		if (saved.isErr()) return err(saved.error);
		// Read after the write, since a check may have replaced the map.
		const unconfirmed = this._data.unconfirmedTransactions;
		if (txid in unconfirmed) {
			delete unconfirmed[txid];
		}
		// No longer observed, so a count of its misses is over (issue #935).
		this._noTxindexMisses.delete(txid);
		const savedUnconfirmed = await this.saveWalletData(
			'unconfirmedTransactions',
			unconfirmed
		);
		if (savedUnconfirmed.isErr()) return err(savedUnconfirmed.error);
		return ok(`Deleted transaction ${txid}.`);
	}

	/**
	 * Sets "exists" to false for a given on-chain transaction id. A refresh
	 * whose lookup goes out after this and gets the transaction from the server
	 * sets it back to true (issue #945). One whose lookup was already in flight
	 * leaves it false and does not watch it again (issue #964).
	 * @param {string} txid
	 * @returns {Promise<Result<string>>}
	 */
	async addGhostTransaction({
		txid
	}: {
		txid: string;
	}): Promise<Result<string>> {
		const held = txid in this._data.transactions;
		if (held) {
			this._data.transactions[txid].exists = false;
			this._ghostClearings.set(txid, (this._ghostClearings.get(txid) ?? 0) + 1);
			this._recordRepairs += 1;
		}
		const saved = await this.saveTransactions(held ? [txid] : []);
		if (saved.isErr()) return err(saved.error);
		return ok(`Marked transaction ${txid} as gone.`);
	}

	/**
	 * Fee-bumps an unconfirmed wallet transaction, by replacing it (RBF) or by
	 * spending its outputs back to the wallet (CPFP), then broadcasts the new
	 * transaction and records the boost.
	 * @param {string} txid
	 * @param {EBoostType} type
	 * @param {number} [satsPerByte]
	 * @returns {Promise<Result<IBoostRes>>} A BoostError names the failed step.
	 */
	public async boost(params: IBoost): Promise<Result<IBoostRes>> {
		const options = { ...params };
		return this.runSend(() => this.boostLocked(options));
	}

	private async boostLocked({
		txid,
		type,
		satsPerByte
	}: IBoost): Promise<Result<IBoostRes>> {
		if (this._multisig) return err(new MultisigSpendError());
		if (this.isWatchOnly) return err(new WatchOnlySigningError());
		try {
			const setup =
				type === EBoostType.rbf
					? await this.transaction.setupRbf({ txid })
					: await this.transaction.setupCpfp({ txid, satsPerByte });
			if (setup.isErr()) {
				return err(
					new BoostError('NOT_BOOSTABLE', setup.error.message, setup.error)
				);
			}
			// setupRbf stages the fast rate. updateFee applies a requested one
			// with the fee-overpayment guards.
			if (type === EBoostType.rbf && satsPerByte !== undefined) {
				const feeRes = this.transaction.updateFee({ satsPerByte });
				if (feeRes.isErr()) {
					return err(
						new BoostError('INVALID_FEE', feeRes.error.message, feeRes.error)
					);
				}
			}
			const fee = this.transaction.data.fee;
			if (type === EBoostType.rbf) {
				// BIP 125: a replacement that does not pay more than the original
				// is rejected by every node.
				const original =
					this._data.unconfirmedTransactions[txid] ??
					this._data.transactions[txid];
				const originalFee = original ? btcToSats(original.fee) : 0;
				if (fee <= originalFee) {
					return err(
						new BoostError(
							'INVALID_FEE',
							`Replacement fee ${fee} sats does not exceed the original fee ${originalFee} sats; raise the fee rate`
						)
					);
				}
			}
			const createRes = await this.transaction.createTransaction();
			if (createRes.isErr()) {
				return err(
					new BoostError(
						'SEND_FAILED',
						createRes.error.message,
						createRes.error
					)
				);
			}
			const { id, hex } = createRes.value;
			const broadcastRes = await this.electrum.broadcastTransaction({
				rawTx: hex
			});
			if (broadcastRes.isErr()) {
				return err(
					new BoostError(
						'SEND_FAILED',
						broadcastRes.error.message,
						broadcastRes.error
					)
				);
			}
			// The boost is on the network, so failing to record it must not report
			// it as failed.
			const recorded = await this.addBoostedTransaction({
				oldTxId: txid,
				newTxId: id,
				type,
				fee
			});
			if (recorded.isErr()) {
				this.logger.warn(
					`Failed to record boosted transaction ${id}: ${recorded.error.message}`
				);
			}
			return ok({ id, hex, fee });
		} finally {
			await this.transaction.resetSendTransaction();
		}
	}

	/**
	 * Adds a boosted transaction id to the boostedTransactions object.
	 * @param {string} newTxId
	 * @param {string} oldTxId
	 * @param {EBoostType} [type]
	 * @param {number} fee
	 * @returns {Promise<Result<IBoostedTransaction>>}
	 */
	private async addBoostedTransaction({
		newTxId,
		oldTxId,
		type,
		fee
	}: {
		newTxId: string;
		oldTxId: string;
		type: EBoostType;
		fee: number;
	}): Promise<Result<IBoostedTransaction>> {
		try {
			const boostedTransactions = this._data.boostedTransactions;
			const parentTransactions = this.getBoostedTransactionParents({
				txid: oldTxId,
				boostedTransactions
			});
			parentTransactions.push(oldTxId);
			const boostedTx: IBoostedTransaction = {
				parentTransactions: parentTransactions,
				childTransaction: newTxId,
				type,
				fee
			};
			const boostedTransaction: IBoostedTransactions = {
				[oldTxId]: boostedTx
			};
			this._data.boostedTransactions = {
				...this._data.boostedTransactions,
				...boostedTransaction
			};

			// Only delete the old transaction if it was an RBF
			const deleted =
				type === EBoostType.rbf
					? await this.deleteOnChainTransactionById({ txid: oldTxId })
					: undefined;

			const saved = await this.saveWalletData(
				'boostedTransactions',
				this._data.boostedTransactions
			);
			if (deleted?.isErr()) return err(deleted.error);
			if (saved.isErr()) return err(saved.error);
			return ok(boostedTx);
		} catch (e) {
			return err(e);
		}
	}

	/**
	 * Returns an array of parents for a boosted transaction id.
	 * @param {string} txid
	 * @param {IBoostedTransactions} [boostedTransactions]
	 * @returns {string[]}
	 */
	getBoostedTransactionParents = ({
		txid,
		boostedTransactions
	}: {
		txid: string;
		boostedTransactions?: IBoostedTransactions;
	}): string[] => {
		if (!boostedTransactions) {
			boostedTransactions = this.getBoostedTransactions();
		}
		const boostObj = Object.values(boostedTransactions).find((boostObject) => {
			return boostObject.childTransaction === txid;
		});

		return boostObj?.parentTransactions ?? [];
	};

	/**
	 * Returns boosted transactions object.
	 * @returns {IBoostedTransactions}
	 */
	getBoostedTransactions = (): IBoostedTransactions => {
		return this._data.boostedTransactions;
	};

	/**
	 * This completely resets the send transaction state.
	 * @returns {Promise<Result<string>>}
	 */
	async resetSendTransaction(): Promise<Result<string>> {
		return await this.transaction.resetSendTransaction();
	}

	/**
	 * Returns an array of transactions that can be boosted with cpfp and rbf.
	 * @returns {{cpfp: IFormattedTransaction[], rbf: IFormattedTransaction[]}}
	 */
	getBoostableTransactions(): {
		cpfp: IFormattedTransaction[];
		rbf: IFormattedTransaction[];
	} {
		const cpfp: IFormattedTransaction[] = [];
		const rbf: IFormattedTransaction[] = [];
		Object.values(this._data.unconfirmedTransactions).map((tx) => {
			if (tx.rbf) rbf.push(tx);
			cpfp.push(tx); // All unconfirmed transactions can be cpfp'd.
		});
		return { cpfp, rbf };
	}

	/**
	 * Returns the wallet's root key, without re-running the seed's PBKDF2.
	 * @returns {Promise<Result<BIP32Interface>>}
	 */
	getBip32Interface = async (): Promise<Result<BIP32Interface>> => {
		try {
			if (!this._root) return err(new WatchOnlySigningError());
			// A copy, so a caller setting network or lowR on it, or writing to
			// its key buffers (fromPrivateKey keeps the ones it is given),
			// cannot change the root every other key in this wallet uses.
			const root = bip32.fromPrivateKey(
				Buffer.from(this._root.privateKey!),
				Buffer.from(this._root.chainCode),
				toBitcoinJsNetwork(this._network)
			);
			return ok(root);
		} catch (e) {
			return err(e);
		}
	};

	/**
	 * Adds a specified input to the current transaction.
	 * @param {IUtxo} input
	 * @returns {Result<IUtxo[]>}
	 */
	public addTxInput({ input }: { input: IUtxo }): Result<IUtxo[]> {
		try {
			if (input.value < getDustThreshold(input.address)) {
				return err('Input value is below dust limit.');
			}
			const txData = this.transaction.data;
			const inputs = txData?.inputs ?? [];
			const newInputs = [...inputs, input];
			const updateRes = this.transaction.updateSendTransaction({
				transaction: {
					inputs: newInputs
				}
			});
			if (updateRes.isErr()) return err(updateRes.error);
			return ok(newInputs);
		} catch (e) {
			this.logger.error('Failed to add transaction input.', e);
			return err(e);
		}
	}

	/**
	 * Removes the specified input from the current transaction.
	 * @param {IUtxo} input
	 * @returns {Result<IUtxo[]>}
	 */
	public removeTxInput({ input }: { input: IUtxo }): Result<IUtxo[]> {
		try {
			const txData = this.transaction.data;
			const txInputs = txData?.inputs ?? [];
			const newInputs = txInputs.filter((txInput) => {
				return !objectsMatch(input, txInput);
			});
			const updateRes = this.transaction.updateSendTransaction({
				transaction: {
					inputs: newInputs
				}
			});
			if (updateRes.isErr()) return err(updateRes.error);
			return ok(newInputs);
		} catch (e) {
			this.logger.error('Failed to remove transaction input.', e);
			return err(e);
		}
	}

	/**
	 * Adds a specified tag to the current transaction.
	 * @param {string} tag
	 * @returns {Result<string>}
	 */
	addTxTag({ tag }: { tag: string }): Result<string> {
		try {
			const txData = this.transaction.data;
			let tags = [...txData.tags, tag];
			tags = [...new Set(tags)]; // remove duplicates
			const updateRes = this.transaction.updateSendTransaction({
				transaction: {
					...txData,
					tags
				}
			});
			if (updateRes.isErr()) return err(updateRes.error);
			return ok('Tag successfully added');
		} catch (e) {
			this.logger.error('Failed to add transaction tag.', e);
			return err(e);
		}
	}

	/**
	 * Removes a specified tag from the current transaction.
	 * @param {string} tag
	 * @returns {Result<string>}
	 */
	removeTxTag({ tag }: { tag: string }): Result<string> {
		try {
			const txData = this.transaction.data;
			const tags = txData.tags;
			const newTags = tags.filter((t) => t !== tag);

			const updateRes = this.transaction.updateSendTransaction({
				transaction: {
					...txData,
					tags: newTags
				}
			});
			if (updateRes.isErr()) return err(updateRes.error);
			return ok('Tag successfully removed');
		} catch (e) {
			this.logger.error('Failed to remove transaction tag.', e);
			return err(e);
		}
	}

	/**
	 * Updates the fee rate for the current transaction to the preferred value if none set.
	 * @param {number} [satsPerByte]
	 * @param {EFeeId} [selectedFeeId]
	 * @returns {Result<string>}
	 */
	setupFeeForOnChainTransaction({
		satsPerByte,
		selectedFeeId
	}: {
		satsPerByte?: number;
		selectedFeeId?: EFeeId;
	}): Result<string> {
		try {
			const transactionData = this.transaction.data;
			if (!satsPerByte) {
				satsPerByte = transactionData?.satsPerByte ?? 1;
				satsPerByte =
					this.selectedFeeId === EFeeId.none
						? satsPerByte
						: (this.feeEstimates as Partial<Record<EFeeId, number>>)[
								this.selectedFeeId
						  ];
			}
			const res = this.transaction.updateFee({
				satsPerByte: satsPerByte ?? 1,
				selectedFeeId
			});
			if (res.isErr()) {
				this.logger.warn(res.error.message);
				return err(res.error);
			}

			return ok('Fee has been changed successfully');
		} catch (e) {
			return err(e);
		}
	}

	/**
	 * Used to temporarily update the balance until the Electrum server catches up after sending a transaction.
	 * The write is not awaited; a refusal of it is logged.
	 * @param {number} balance
	 * @returns {Result<string>}
	 */
	public updateWalletBalance({ balance }: { balance: number }): Result<string> {
		try {
			this._data.balance = balance;
			void this.saveWalletData('balance', balance).then((saved) => {
				if (saved.isErr()) {
					this.logger.error(
						`Failed to persist the balance: ${saved.error.message}`
					);
				}
			});
			return ok('Successfully updated balance.');
		} catch (e) {
			return err(e);
		}
	}

	/**
	 * Updates the fee estimates for the current network.
	 * @public
	 * @async
	 * @param {boolean} [forceUpdate] Ignores the timestamp if set true and forces the update
	 * @returns {Promise<Result<IOnchainFees>>}
	 */
	public async updateFeeEstimates(
		forceUpdate = false
	): Promise<Result<IOnchainFees>> {
		const timestamp = this.feeEstimates.timestamp;
		const difference = Math.floor((Date.now() - timestamp) / 1000);
		// Below 0 when the clock was set back: nothing would be asked until it
		// has caught up with the last answer.
		if (!forceUpdate && difference >= 0 && difference < 60) {
			return ok(this.feeEstimates);
		}
		const feeEstimates = await this.fetchFeeEstimates();
		this.feeEstimates = feeEstimates;
		await this.saveWalletData('feeEstimates', feeEstimates);
		return ok(feeEstimates);
	}

	/**
	 * Get addresses from a given private key.
	 * @param {string} privateKey
	 * @param {EAddressType[]} [_addressTypes]
	 * @returns {Result<IGetAddressesFromPrivateKey>}
	 */
	public getAddressesFromPrivateKey(
		privateKey: string,
		// p2wsh is excluded: a single private key cannot form a multisig script.
		_addressTypes = getAddressTypes().filter((t) => t !== EAddressType.p2wsh)
	): Result<IGetAddressesFromPrivateKey> {
		try {
			const network = this.getBitcoinNetwork();
			return getAddressesFromPrivateKey({
				privateKey,
				addrTypes: _addressTypes,
				network
			});
		} catch (e) {
			return err(e);
		}
	}

	/**
	 * Asks Electrum for the balance and UTXOs of a given private key's
	 * addresses, and returns them with its key pair.
	 * @async
	 * @param {string} privateKey
	 * @returns {Promise<Result<IPrivateKeyInfo>>}
	 */
	public async fetchPrivateKeyInfo(
		privateKey: string
	): Promise<Result<IPrivateKeyInfo>> {
		if (!privateKey) return err('No private key provided.');
		const addressesRes = this.getAddressesFromPrivateKey(privateKey);
		if (addressesRes.isErr()) {
			return err(addressesRes.error);
		}
		const { addresses, keyPair } = addressesRes.value;
		const addressData: TUnspentAddressScriptHashData = {};
		addresses.map(({ address, publicKey }) => {
			const scriptHash = getScriptHash({ address, network: this._network });
			addressData[scriptHash] = {
				scriptHash,
				address,
				index: 0,
				path: '',
				publicKey
			};
		});

		const getUtxoRes = await this.electrum.listUnspentAddressScriptHashes({
			addresses: addressData
		});
		if (getUtxoRes.isErr()) {
			return err(getUtxoRes.error);
		}
		const { balance, utxos } = getUtxoRes.value;
		return ok({ balance, utxos, keyPair, addresses });
	}

	/**
	 * Sweeps a private key to a given address.
	 * @async
	 * @param {string} privateKey
	 * @param {string} toAddress
	 * @param {number} [satsPerByte]
	 * @param {boolean} [broadcast]
	 * @param {boolean} [combineWithWalletUtxos]
	 * @returns {Promise<Result<ISweepPrivateKeyRes>>}
	 */
	public async sweepPrivateKey(
		params: ISweepPrivateKey
	): Promise<Result<ISweepPrivateKeyRes>> {
		const options = { ...params };
		return this.runSend(() => this.sweepPrivateKeyLocked(options));
	}

	private async sweepPrivateKeyLocked({
		privateKey,
		toAddress,
		satsPerByte = this.feeEstimates.normal,
		broadcast = true,
		combineWithWalletUtxos = false
	}: ISweepPrivateKey): Promise<Result<ISweepPrivateKeyRes>> {
		// The sweep transaction is signed through the wallet signing path, which
		// requires the wallet's own keys even for an externally provided key.
		if (this._multisig) return err(new MultisigSpendError());
		if (this.isWatchOnly) return err(new WatchOnlySigningError());
		const privateKeyInfo = await this.fetchPrivateKeyInfo(privateKey);
		if (privateKeyInfo.isErr()) {
			return err(privateKeyInfo.error);
		}
		const { keyPair } = privateKeyInfo.value;
		if (!privateKeyInfo.value.utxos.length) {
			return err('No UTXOs found for this private key.');
		}
		// addInput refuses a coin below its script's dust threshold, so one
		// unsolicited dust deposit would abort the sweep of every other coin.
		let utxos: IUtxo[] = privateKeyInfo.value.utxos
			.filter((utxo) => utxo.value >= getDustThreshold(utxo.address))
			.map((utxo) => {
				return { ...utxo, keyPair };
			});
		if (!utxos.length) {
			return err('Every UTXO held by this key is below the dust limit.');
		}
		const balance = utxos.reduce((total, utxo) => total + utxo.value, 0);
		if (combineWithWalletUtxos) {
			// setupTransaction only drops frozen coins it gathers itself, not an
			// explicit utxos list.
			const walletUtxos = this.transaction.removeBlackListedUtxos(
				this._data.utxos
			);
			utxos = [...walletUtxos, ...utxos];
		}
		await this.transaction.resetSendTransaction();
		try {
			await this.transaction.setupTransaction({
				satsPerByte,
				utxos,
				outputs: [{ address: toAddress, value: balance, index: 0 }]
			});
			const sendMaxRes = await this.transaction.sendMax({
				address: toAddress,
				satsPerByte,
				transaction: {
					...this.transaction.data,
					outputs: [{ address: toAddress, value: balance, index: 0 }],
					inputs: utxos,
					satsPerByte
				}
			});
			if (sendMaxRes.isErr()) {
				return err(sendMaxRes.error);
			}
			const createRes = await this.transaction.createTransaction({});
			if (createRes.isErr()) {
				return err(createRes.error);
			}
			const response = {
				...createRes.value,
				balance
			};
			if (!broadcast) {
				return ok(response);
			}
			const broadcastResponse = await this.electrum.broadcastTransaction({
				rawTx: response.hex,
				subscribeToOutputAddress: false
			});
			if (broadcastResponse.isErr()) {
				return err(broadcastResponse.error);
			}
			response.id = broadcastResponse.value;
			return ok(response);
		} finally {
			// The staged inputs carry the swept key pair, so they do not stay
			// staged (#1011). The response already holds the hex and the
			// balance.
			await this.transaction.resetSendTransaction();
		}
	}

	public getAddressInfoFromScriptHash(scriptHash: string): Result<{
		address: IAddress;
		addressType: EAddressType;
	}> {
		const addresses = this._data.addresses;
		let address: { address: IAddress; addressType: EAddressType } | undefined;
		for (const addressType in addresses) {
			if (scriptHash in addresses[addressType as EAddressType]) {
				address = {
					address: addresses[addressType as EAddressType][scriptHash],
					addressType: addressType as EAddressType
				};
				break; // Exit the loop once the address is found
			}
		}
		return address ? ok(address) : err('Address not found');
	}

	/**
	 * Allows the user to update the gap limit options.
	 * @param gapLimitOptions
	 * @returns {Promise<Result<TGapLimitOptions>>}
	 */
	public updateGapLimit(
		gapLimitOptions: TGapLimitOptions
	): Result<TGapLimitOptions> {
		if (!gapLimitOptions) {
			return err('No gap limit options provided.');
		}
		if (
			!isPositive(gapLimitOptions.lookAhead) ||
			!isPositive(gapLimitOptions.lookBehind) ||
			!isPositive(gapLimitOptions.lookAheadChange) ||
			!isPositive(gapLimitOptions.lookBehindChange)
		) {
			return err('All gap limit options must be positive.');
		}
		this.gapLimitOptions = gapLimitOptions;
		return ok(this.gapLimitOptions);
	}

	/**
	 * Asks Electrum for the tx_hashes and heights of a given address's
	 * history.
	 * @param {string} address
	 * @returns {Promise<Result<TTxResult[]>>}
	 */
	public async fetchAddressHistory(
		address: string
	): Promise<Result<TTxResult[]>> {
		try {
			const scriptHash = getScriptHash({ address, network: this._network });
			const response = await this.electrum.getAddressScriptHashesHistory([
				scriptHash
			]);
			if (response.isErr()) {
				return err(response.error);
			}
			if (response.value.data[0].error?.message) {
				return err(response.value.data[0].error.message);
			}
			return ok(response.value.data[0].result);
		} catch (e) {
			return err(e);
		}
	}

	/**
	 * Asks Electrum for the details of a given transaction.
	 * @param {string} txid
	 * @returns {Promise<Result<TTxDetails>>}
	 */
	public async fetchTransactionDetails(
		txid: string
	): Promise<Result<TTxDetails>> {
		try {
			const details = await this.electrum.getTransactions({
				txHashes: [{ tx_hash: txid }],
				rejectFailedBatches: true
			});
			if (details.isErr()) return err(details.error);
			const entries = details.value.data;
			if (entries.length === 0) {
				return err(
					EWalletErrorCode.ELECTRUM_TRANSACTION_RESPONSE_MISSING,
					'Electrum returned no transaction details for the requested transaction'
				);
			}
			const [entry] = entries;
			if (entries.length !== 1 || !entry)
				return err('Unexpected Electrum transaction response');
			if (entry.error)
				return err(
					entry.error.message || 'Electrum refused the transaction request'
				);
			const result = entry.result;
			if (
				typeof result?.txid !== 'string' ||
				result.txid.toLowerCase() !== txid.toLowerCase() ||
				typeof result.hex !== 'string' ||
				result.hex.length === 0
			) {
				return err(
					'Electrum transaction details do not match the requested transaction'
				);
			}
			return ok(result);
		} catch (e) {
			return err(e);
		}
	}

	/**
	 * Used to determine if we're able to boost a transaction either by RBF or CPFP.
	 * @param {string} txid
	 */
	public canBoost(txid: string): ICanBoostResponse {
		const failure = { canBoost: false, rbf: false, cpfp: false };
		try {
			const t =
				this._data.unconfirmedTransactions[txid] ??
				this._data.transactions[txid];

			// transaction not found
			if (!t) {
				return failure;
			}

			// transaction already confirmed
			if (t.height && t.height > 0) {
				return failure;
			}

			// balance is below the recommended base fee
			if (this.getBalance() < TRANSACTION_DEFAULTS.recommendedBaseFee) {
				return failure;
			}

			/*
			 * For an RBF, technically we can reduce the output value and apply it to the fee,
			 * but this might cause issues when paying a merchant that requested a specific amount.
			 */
			const rbf =
				this.rbf &&
				(t.rbf ?? false) &&
				t.type === EPaymentType.sent &&
				t.matchedOutputValue > t.fee &&
				btcToSats(t.matchedOutputValue) >
					TRANSACTION_DEFAULTS.recommendedBaseFee;

			// Performing a CPFP tx requires a new tx and higher fee.
			const cpfp =
				btcToSats(t.matchedOutputValue) >=
				TRANSACTION_DEFAULTS.recommendedBaseFee * 3;

			return { canBoost: rbf || cpfp, rbf, cpfp };
		} catch (e) {
			return failure;
		}
	}

	// The names below were renamed so a name says whether the call asks the
	// network (docs/API-CONVENTIONS.md). Each forwards to its replacement and
	// is removed in the next major release.

	/** @deprecated Use {@link Wallet.refreshUtxos}. */
	public getUtxos(
		params: Parameters<Wallet['refreshUtxos']>[0]
	): Promise<Result<IGetUtxosResponse>> {
		return this.refreshUtxos(params);
	}

	/**
	 * @deprecated Use {@link Wallet.getAddressGap}: the value is the current
	 * gap, not the gap limit.
	 */
	public getGapLimit(
		params: Parameters<Wallet['getAddressGap']>[0]
	): Result<{ addressDelta: number; changeAddressDelta: number }> {
		return this.getAddressGap(params);
	}

	/** @deprecated Use {@link Wallet.fetchNextAvailableAddress}. */
	public getNextAvailableAddress(
		addressType?: EAddressType,
		scan?: TAddressScan
	): Promise<Result<IGetNextAvailableAddressResponse>> {
		return this.fetchNextAvailableAddress(addressType, scan);
	}

	/** @deprecated Use {@link Wallet.fetchAddressBalance}. */
	public getAddressBalance(
		address: string
	): Promise<Result<IGetAddressBalanceRes>> {
		return this.fetchAddressBalance(address);
	}

	/** @deprecated Use {@link Wallet.fetchAddressesBalance}. */
	public getAddressesBalance(addresses?: string[]): Promise<Result<number>> {
		return this.fetchAddressesBalance(addresses);
	}

	/** @deprecated Use {@link Wallet.fetchScriptHashBalance}. */
	public getScriptHashBalance(
		scriptHash: string
	): Promise<Result<IGetAddressBalanceRes>> {
		return this.fetchScriptHashBalance(scriptHash);
	}

	/** @deprecated Use {@link Wallet.fetchAddressHistory}. */
	public getAddressHistory(address: string): Promise<Result<TTxResult[]>> {
		return this.fetchAddressHistory(address);
	}

	/** @deprecated Use {@link Wallet.fetchTransactionDetails}. */
	public getTransactionDetails(tx_hash: string): Promise<Result<TTxDetails>> {
		return this.fetchTransactionDetails(tx_hash);
	}

	/** @deprecated Use {@link Wallet.fetchFeeEstimates}. */
	public getFeeEstimates(network?: Network): Promise<IOnchainFees> {
		return this.fetchFeeEstimates(network);
	}

	/** @deprecated Use {@link Wallet.fetchFeeEstimatesFromElectrum}. */
	public getFeeEstimatesFromElectrum(): Promise<Result<IOnchainFees>> {
		return this.fetchFeeEstimatesFromElectrum();
	}

	/** @deprecated Use {@link Wallet.fetchFeeEstimatesFromHttp}. */
	public getFeeEstimatesFromHttp(network?: Network): Promise<IOnchainFees> {
		return this.fetchFeeEstimatesFromHttp(network);
	}

	/** @deprecated Use {@link Wallet.fetchFallbackFeeEstimates}. */
	public getFallbackFeeEstimates(network?: Network): Promise<IOnchainFees> {
		return this.fetchFallbackFeeEstimates(network);
	}

	/** @deprecated Use {@link Wallet.fetchPrivateKeyInfo}. */
	public getPrivateKeyInfo(
		privateKey: string
	): Promise<Result<IPrivateKeyInfo>> {
		return this.fetchPrivateKeyInfo(privateKey);
	}

	/**
	 * @deprecated Use {@link Wallet.fetchInputData}, which takes
	 * `{ txid, vout }` outpoints.
	 */
	public getInputData({
		inputs
	}: {
		inputs: { tx_hash: string; vout: number }[];
	}): Promise<Result<InputData>> {
		return this.fetchInputData({
			inputs: inputs.map(({ tx_hash, vout }) => ({ txid: tx_hash, vout }))
		});
	}

	/** @deprecated Use {@link Wallet.fetchRbfData}, which takes `{ txid }`. */
	public getRbfData({
		txHash
	}: {
		txHash: ITxHash;
	}): Promise<Result<IRbfData>> {
		return this.fetchRbfData({ txid: txHash.tx_hash });
	}
}
