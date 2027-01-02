/**
 * ElectrumBackend: Adapter wrapping beignet's Electrum class
 * to implement the IChainBackend interface for Lightning chain monitoring.
 */

import type { IChainBackend } from './chain-watcher';
import { ChainBackendUnavailableError } from './chain-watcher';
import type { IFeeEstimator } from '../node/types';
import type { IFeeEstimate } from './types';
import type { Electrum } from '../../electrum';
import {
	AssetSpliceTipChangedError,
	verifyAssetSpliceInclusion,
	type IAssetSpliceInclusionRecovery
} from './asset-splice-inclusion';
import {
	BlockProofs,
	type BlockAnswer,
	type IBlockQuestion
} from './block-proof';
import { FundingBlockProofs } from './funding-block-proof';
import {
	TransactionPlaces,
	type IPlaceHints,
	type PlaceAnswer
} from './transaction-places';
import {
	refusedHistory,
	unansweredRead,
	type IRefusedHistory
} from './unanswered-read';
import type { IAssetSpliceAnchor } from '../channel/asset-splice-lock';
import { fundingProofRule } from '../storage/final-wallet-network';
import * as bitcoin from 'bitcoinjs-lib';

/** A get_merkle answer, in either the wrapped or the bare shape. */
interface IMerkleAnswer {
	error?: unknown;
	data?: { pos?: unknown } | null;
	pos?: unknown;
}

function describeError(data: unknown): string {
	if (typeof data === 'string') return data;
	const message = (data as { message?: unknown } | null)?.message;
	return typeof message === 'string' ? message : String(data);
}

/** The place of a transaction in its block, or an error where the answer has none. */
function positionIn(
	answer: IMerkleAnswer | null | undefined,
	txid: string,
	height: number
): number {
	// rn-electrum-client wraps the answer as { id, error, method, data, network },
	// although Electrum declares the bare { merkle, block_height, pos }.
	const body = answer && 'data' in answer ? answer.data : answer;
	const pos = body?.pos;
	// Index 0 is the coinbase, so a missing position must not default to it.
	if (typeof pos !== 'number' || !Number.isSafeInteger(pos) || pos < 0)
		throw new Error(`No transaction position for ${txid} at height ${height}`);
	return pos;
}

/** How the servers say that they do not know a method. */
const UNKNOWN_METHOD =
	/(unknown|unsupported|invalid|no such) (rpc )?method|unsupported request|method not (found|supported|allowed)|not implemented/i;

/**
 * How the servers say that they have no transaction by a txid: bitcoind with
 * and without its index, and the electrs that ask no bitcoind. A bitcoind that
 * still builds its index says something else.
 */
const NO_SUCH_TRANSACTION =
	/No such mempool or blockchain transaction|^No such mempool transaction\. Use -txindex|^missing transaction/;

/** How the electrs that have an index of their own refuse the verbose form. */
const NO_VERBOSE_FORM = /verbose transactions are .*unsupported/i;
/** What they say of a transaction's place: another block, or none. */
const IN_ANOTHER_BLOCK = /invalid confirmation height/i;
const IN_NO_BLOCK = /not found or is unconfirmed/i;

/**
 * An ElectrumX counts 100 points for each answer that is an error, as "no such
 * transaction" is. From 1,000 points on it slows a client down, at 10,000 it
 * closes the connection, and it forgives one in a second. The others count
 * none.
 */
const COUNTS_ERRORS = /electrumx/i;
/** What it says in place of any answer while it has no time for one. */
const BUSY = /^(server busy|excessive resource usage|internal server error)/;
const MISSES_AT_ONCE = 10;
const MS_PER_MISS = 200_000;

/** For how many transactions that it does not have such a server can be asked. */
class Misses {
	private forgivenAt = 0;

	constructor(private readonly counted: boolean) {}

	/** Takes `wanted` of them, or as many as there are. */
	take(wanted: number): number {
		if (!this.counted) return wanted;
		const most = MISSES_AT_ONCE * MS_PER_MISS;
		const now = Date.now();
		// The clock can be set back, too.
		const owed = Math.min(most, Math.max(0, this.forgivenAt - now));
		const taken = Math.min(wanted, Math.floor((most - owed) / MS_PER_MISS));
		this.forgivenAt = now + owed + taken * MS_PER_MISS;
		return taken;
	}

	giveBack(): void {
		this.forgivenAt -= MS_PER_MISS;
	}
}

/**
 * Why a server took no package, or undefined when it took it. It answers in
 * the protocol's own form, or hands on that of bitcoind.
 */
function packageRefusal(answer: unknown): string | undefined {
	const {
		success,
		errors,
		package_msg: message,
		'tx-results': results
	} = (answer ?? {}) as Record<string, unknown>;
	if (success === true || message === 'success') return undefined;
	const reasons = [
		...(Array.isArray(errors) ? errors : []),
		...Object.values(results ?? {})
	].flatMap((entry): string[] => {
		const reason = (entry as { error?: unknown } | null)?.error ?? entry;
		return typeof reason === 'string' ? [reason] : [];
	});
	return (
		reasons.join('; ') ||
		(typeof message === 'string' ? message : 'no reason given')
	);
}

/** The block id an 80 byte header hex names, or undefined without one. */
function headerHash(hex: unknown): string | undefined {
	if (typeof hex !== 'string' || !hex) return undefined;
	try {
		return bitcoin.Block.fromHex(hex).getId();
	} catch {
		return undefined;
	}
}

/** Whether the header `hex` names `hash` as its parent. */
function buildsOn(hex: unknown, hash: string): boolean {
	if (typeof hex !== 'string' || !hex) return false;
	try {
		const { prevHash } = bitcoin.Block.fromHex(hex);
		return (
			!!prevHash && Buffer.from(prevHash).reverse().toString('hex') === hash
		);
	} catch {
		return false;
	}
}

/** The wallet's fee tier for a confirmation target. */
function feeTier(targetBlocks: number): 'fast' | 'normal' | 'slow' {
	if (targetBlocks <= 2) return 'fast';
	return targetBlocks <= 6 ? 'normal' : 'slow';
}

/**
 * Wraps beignet's Electrum class to implement IChainBackend.
 *
 * This is a thin adapter — the underlying Electrum class handles
 * connection management, reconnection, and protocol details.
 */
export class ElectrumBackend implements IChainBackend, IFeeEstimator {
	private electrum: Electrum;
	private serverGeneration = 0;
	private headerCallback: ((height: number, linked?: boolean) => void) | null =
		null;
	/**
	 * The header last handed on, by hash, with the callback it went to. The
	 * callback carries a height alone, and a watcher reads a height at or
	 * below its tip as a replaced tip (it forgets every final funding's
	 * confirmation), so the same block must not reach the same callback
	 * twice: every resubscribe answers with the current tip (issue #2228).
	 */
	private lastForwarded: {
		onNewBlock: (height: number) => void;
		height: number;
		hash: string;
	} | null = null;
	private readonly scopedCallbacks = new Set<() => void>();
	/**
	 * Tracked subscriptions, keyed by script hash. Multiple watchers can share
	 * one script (a funding output gets a confirmation watch and a spend
	 * watch), so callbacks accumulate behind one dispatcher per hash. The
	 * dispatcher reference is stable so the Electrum layer can dedupe the
	 * repeat registrations resubscribeAll performs after every reconnect.
	 */
	private subscribedScriptHashes: Map<
		string,
		{ callbacks: Set<() => void>; dispatcher: () => void }
	> = new Map();
	/**
	 * The onReceive delegate this backend installed, per Electrum instance, with
	 * the handler it displaced. Compared by identity so a re-subscribe never
	 * wraps its own wrapper. Keyed by instance rather than held in one field
	 * because failing over and back (A to B to A) leaves A holding a delegate
	 * this backend installed: a single field remembers only B's, so A's own
	 * delegate reads as foreign and gets wrapped a second time, reporting every
	 * header twice. The displaced handler is captured here rather than read back
	 * from a mutable field, which is what made a second install recurse into
	 * itself.
	 */
	private _headerDelegates = new WeakMap<
		Electrum,
		{
			delegate: (data: unknown, rollback?: boolean) => void;
			previous: ((data: unknown, rollback?: boolean) => void) | undefined;
		}
	>();
	private _reconnectTimer: ReturnType<typeof setInterval> | null = null;
	/** The scripts whose last history read the server refused (#2440). */
	private readonly refusedHistories = new Map<string, IRefusedHistory>();
	/** Timeout in ms for individual Electrum RPC calls (default 30s) */
	readonly callTimeoutMs: number;
	/** The proofs of fundings under the rules for real blocks. */
	private readonly fundingProofs: FundingBlockProofs;
	/** The wallet host's questions about blocks, under the same rules. */
	private readonly blockProofs: BlockProofs;
	/** Consecutive reconnect failures — used for failover signaling */
	private _consecutiveFailures = 0;
	/** Threshold of consecutive failures before emitting failover request */
	readonly failoverThreshold: number;
	/** Callback invoked when failover threshold is reached */
	onFailoverNeeded:
		| ((consecutiveFailures: number) => void | Promise<void>)
		| null = null;
	/** Callback invoked after subscriptions are (re)established on reconnect. */
	onResubscribed: (() => void) | null = null;

	constructor(
		electrum: Electrum,
		callTimeoutMs = 30_000,
		failoverThreshold = 3
	) {
		this.electrum = electrum;
		this.callTimeoutMs = callTimeoutMs;
		this.blockProofs = new BlockProofs(
			(): Electrum => this.electrum,
			callTimeoutMs,
			(): number | undefined => this.realBlockFloor()
		);
		this.fundingProofs = new FundingBlockProofs(
			(): Electrum => this.electrum,
			callTimeoutMs,
			(height, hash, tip): void => this.blockProofs.learn(height, hash, tip)
		);
		this.failoverThreshold = failoverThreshold;
	}

	/** Replace the underlying Electrum instance (used during failover) */
	setElectrum(electrum: Electrum): void {
		if (electrum !== this.electrum) {
			this.serverGeneration++;
			this._detachHeaderDelegate(this.electrum);
			for (const [scriptHash, entry] of this.subscribedScriptHashes) {
				this.electrum.removeScriptHashCallback({
					scriptHash,
					onReceive: entry.dispatcher
				});
				entry.dispatcher = this.scriptDispatcher(entry.callbacks);
			}
		}
		this.electrum = electrum;
		this._consecutiveFailures = 0;
	}

	/**
	 * Take this backend's delegate back off the instance it is leaving, so a
	 * server that keeps delivering headers cannot report blocks to a backend
	 * that has moved on. Only possible while our delegate is the installed one:
	 * anything wrapped on top of it owns the chain now, so the record is kept
	 * instead, which is what lets a later failback recognise the delegate as
	 * ours rather than wrapping it again.
	 */
	private _detachHeaderDelegate(electrum: Electrum): void {
		const installed = this._headerDelegates.get(electrum);
		if (!installed || electrum.onReceive !== installed.delegate) {
			return;
		}
		electrum.onReceive = installed.previous;
		this._headerDelegates.delete(electrum);
	}

	getConsecutiveFailures(): number {
		return this._consecutiveFailures;
	}

	/**
	 * Counts one failure of the server, and asks for another one from the
	 * threshold on. The reconnect monitor does so for a watcher that runs, and
	 * the node for one that could not start. A wallet that was stopped has no
	 * server to fail, and a failover would connect it again.
	 */
	noteFailure(): void {
		if (this.electrum.isDisconnected) return;
		this._consecutiveFailures++;
		if (
			this._consecutiveFailures >= this.failoverThreshold &&
			this.onFailoverNeeded
		) {
			void this.onFailoverNeeded(this._consecutiveFailures);
		}
	}

	/** Whether the wallet is on a server that it chose. Never dials. */
	isConnected(): boolean {
		return this.electrum.connectedServer !== '';
	}

	/**
	 * Race a promise against a timeout. Rejects with a descriptive error if timeout fires.
	 * The timeout timer is cleaned up in .finally() to prevent timer leaks.
	 */
	private withTimeout<T>(promise: Promise<T>, label: string): Promise<T> {
		let timer: ReturnType<typeof setTimeout>;
		const timeout = new Promise<never>((_, reject) => {
			timer = setTimeout(() => {
				reject(
					new Error(
						`Electrum call timed out after ${this.callTimeoutMs}ms: ${label}`
					)
				);
			}, this.callTimeoutMs);
		});
		return Promise.race([promise, timeout]).finally(() => {
			clearTimeout(timer);
		});
	}

	/**
	 * Re-subscribe all tracked script hashes and the header subscription.
	 * Call this after an Electrum reconnect to restore all subscriptions.
	 */
	async resubscribeAll(): Promise<void> {
		// Re-subscribe to headers
		if (this.headerCallback) {
			await this.subscribeToHeaders(this.headerCallback);
		}
		// Re-subscribe to all tracked script hashes
		for (const [scriptHash, entry] of this.subscribedScriptHashes) {
			try {
				await this.withTimeout(
					this.electrum.subscribeToAddresses({
						scriptHashes: [scriptHash],
						onReceive: entry.dispatcher
					}),
					`resubscribe(${scriptHash.slice(0, 8)}...)`
				);
			} catch {
				// Swallow timeout errors — retry next interval
			}
		}

		// A swap claim can arrive during a disconnect, with no further
		// script change before the next block. Wake scoped watches now.
		for (const callback of [...this.scopedCallbacks]) {
			try {
				callback();
			} catch {
				// A failed listener cannot block other watches.
			}
		}

		// Subscriptions only fire on FUTURE changes, so a confirmation/spend that
		// landed while we were disconnected would be missed. Let the chain watcher
		// re-scan now that the connection is back.
		if (this.onResubscribed) {
			try {
				this.onResubscribed();
			} catch {
				/* best effort */
			}
		}
	}

	async subscribeToHeaders(
		onNewBlock: (height: number, linked?: boolean) => void
	): Promise<void> {
		this.headerCallback = onNewBlock;

		let result = await this.withTimeout(
			this.electrum.subscribeToHeader(),
			'subscribeToHeaders'
		);
		// Retry once after a short delay — the wallet's own header subscription
		// (fire-and-forget in connectToElectrum) may still be in-flight.
		if (result.isErr()) {
			await new Promise((r) => setTimeout(r, 1000));
			result = await this.withTimeout(
				this.electrum.subscribeToHeader(),
				'subscribeToHeaders(retry)'
			);
		}
		if (result.isErr()) {
			throw new Error(`Failed to subscribe to headers: ${result.error}`);
		}

		// Install the delegate once per Electrum instance, keyed on what is
		// actually installed on THAT instance: a resubscribe (after a reconnect,
		// after failover re-points this backend, or after a failback to a server
		// this backend wrapped before) must not wrap a delegate it already
		// installed, which would report every block twice.
		const electrum = this.electrum;
		const installed = this._headerDelegates.get(electrum);
		if (!installed || electrum.onReceive !== installed.delegate) {
			const previousOnReceive = electrum.onReceive;
			const delegate = (data: unknown, rollback?: boolean): void => {
				previousOnReceive?.(data, rollback);
				// Electrum header subscription data arrives as an array with { height, hex }
				if (
					Array.isArray(data) &&
					data.length > 0 &&
					typeof data[0]?.height === 'number'
				) {
					if (this.headerCallback) {
						const { height, hex } = data[0];
						if (rollback)
							this.forwardRollback(this.headerCallback, height, hex);
						this.forwardHeader(
							this.headerCallback,
							height,
							headerHash(hex),
							hex
						);
					}
				}
			};
			this._headerDelegates.set(electrum, {
				delegate,
				previous: previousOnReceive
			});
			electrum.onReceive = delegate;
		}

		// Initial height from subscription result, or rather the wallet's
		// stored tip: a server one block behind (where a failover often lands)
		// answers with the tip's parent, which the wallet ignores, and a
		// notification that lands while the answer is applied replaces it.
		// Handed on, either answer steps the watcher's tip back below the
		// block the wallet holds (issue #2228). A stand-in with no stored
		// header, or none with a hash, hands on the answer.
		const stored = electrum.getBlockHeader?.();
		const header = stored?.hash && stored.height ? stored : result.value;
		if (header && header.height) {
			this.forwardHeader(
				onNewBlock,
				header.height,
				header.hash || undefined,
				header.hex
			);
		}

		// Auto-start reconnect monitor after successful header subscription
		if (!this._reconnectTimer) {
			this.startReconnectMonitor();
		}
	}

	/**
	 * Start a periodic reconnect monitor that pings the Electrum server.
	 * On failure, calls resubscribeAll() to restore all subscriptions.
	 */
	startReconnectMonitor(intervalMs = 30_000): void {
		this.stopReconnectMonitor();
		// It counts from the start that brought it here, not the ones before.
		this._consecutiveFailures = 0;
		const tick = async (): Promise<void> => {
			// A stopped Electrum instance refuses every subscribe by design, and
			// that refusal is not a server fault: counted, it drives
			// onFailoverNeeded, whose daemon handler calls connectToElectrum and
			// puts the stopped wallet fully back on the network. Skipped rather
			// than stopping the monitor, because an explicit connect revives the
			// same instance and the next tick has to resume watching it.
			if (this.electrum.isDisconnected) return;
			try {
				// Lightweight ping: attempt to subscribe to header (no-op if already
				// subscribed). Wrapped in the call timeout — a hanging server (e.g.
				// Fulcrum mid-restart) must not stall the monitor itself.
				//
				// pingHeaderSubscription rather than subscribeToHeader: a
				// reconciliation the reported header could not complete is left
				// out of the subscription result (it is not a subscription
				// fault, and ChainWatcher.start refuses work without one), but
				// the history RPCs behind it are this server's. A server that
				// answers blockchain.headers.subscribe while failing those
				// batches is precisely what this monitor exists to rotate away
				// from, and in the daemon it is the only path to a second one.
				const result = await this.withTimeout(
					this.electrum.pingHeaderSubscription(),
					'reconnectMonitorPing'
				);
				if (result.isErr()) {
					// Re-checked after the await: a disconnect that landed while
					// the ping was in flight is what produced this error, not
					// the server.
					if (this.electrum.isDisconnected) return;
					this.noteFailure();
					await this.resubscribeAll();
				} else {
					this._consecutiveFailures = 0;
				}
			} catch {
				if (this.electrum.isDisconnected) return;
				this.noteFailure();
				try {
					await this.resubscribeAll();
				} catch {
					// Resubscribe also failed — will retry next interval
				}
			}
		};
		this._reconnectTimer = setInterval((): void => {
			void tick();
		}, intervalMs);
		if (this._reconnectTimer.unref) {
			this._reconnectTimer.unref();
		}
	}

	/**
	 * Stop the reconnect monitor.
	 */
	stopReconnectMonitor(): void {
		if (this._reconnectTimer) {
			clearInterval(this._reconnectTimer);
			this._reconnectTimer = null;
		}
	}

	/**
	 * Forward a new block notification from the Electrum subscription.
	 * Call this from the Electrum onReceive callback when a new block arrives.
	 */
	notifyNewBlock(height: number): void {
		// A height with no hash names no block, so whatever comes next is not
		// a repeat of the header before it.
		this.lastForwarded = null;
		if (this.headerCallback) {
			this.headerCallback(height);
		}
	}

	/**
	 * Hands a header to `onNewBlock` unless it is the block that callback was
	 * handed last. A different block at the same height (a tip replaced at
	 * its own height) has a different hash and goes through, so the watcher
	 * still reads it as a replaced tip. A callback handed nothing yet (a
	 * watcher started again, or another one) gets the tip, repeat or not.
	 */
	private forwardHeader(
		onNewBlock: (height: number, linked?: boolean) => void,
		height: number,
		hash: string | undefined,
		hex: unknown
	): void {
		const last = this.lastForwarded;
		if (last?.onNewBlock === onNewBlock && last.hash === hash) return;
		this.lastForwarded =
			hash === undefined ? null : { onNewBlock, height, hash };
		onNewBlock(
			height,
			last?.onNewBlock === onNewBlock && buildsOn(hex, last.hash)
		);
	}

	/**
	 * A callback that trails the wallet would read a rollback above its own
	 * tip as growth. It is handed its own height again first, which it reads
	 * as a replaced tip. Skipped when the rollback is built on that tip, which
	 * is then still in the chain. Across a wider gap that cannot be told, and
	 * a tip wrongly read as replaced only has its confirmations read again.
	 */
	private forwardRollback(
		onNewBlock: (height: number) => void,
		height: number,
		hex: unknown
	): void {
		const last = this.lastForwarded;
		if (last?.onNewBlock !== onNewBlock || last.height >= height) return;
		if (!buildsOn(hex, last.hash)) onNewBlock(last.height);
	}

	/**
	 * Remove a script hash from the tracked set (memory cleanup).
	 * Does not unsubscribe at the Electrum protocol level (no such command),
	 * but prevents re-subscription on reconnect and detaches the callbacks
	 * from the Electrum layer so notifications stop reaching them.
	 */
	unsubscribeScriptHash(scriptHash: string): boolean {
		const entry = this.subscribedScriptHashes.get(scriptHash);
		if (!entry) {
			return false;
		}
		this.subscribedScriptHashes.delete(scriptHash);
		for (const callback of entry.callbacks)
			this.scopedCallbacks.delete(callback);
		entry.callbacks.clear();
		this.electrum.removeScriptHashCallback({
			scriptHash,
			onReceive: entry.dispatcher
		});
		return true;
	}

	/**
	 * Undo what one FAILED subscribe attempt added: the attempt's own callback,
	 * and the whole entry (wallet-layer dispatcher included) only when nothing
	 * else holds callbacks for the hash. Callers retry with a fresh closure, so
	 * keeping a failed attempt's callback would deliver every later
	 * notification to it AND its successful successor.
	 */
	private _rollbackScriptHashCallback(
		scriptHash: string,
		entry: { callbacks: Set<() => void>; dispatcher: () => void },
		onChange: () => void,
		hadCallback: boolean
	): void {
		if (hadCallback) return;
		entry.callbacks.delete(onChange);
		if (entry.callbacks.size > 0) return;
		if (this.subscribedScriptHashes.get(scriptHash) === entry) {
			this.subscribedScriptHashes.delete(scriptHash);
		}
		this.electrum.removeScriptHashCallback({
			scriptHash,
			onReceive: entry.dispatcher
		});
	}

	/** A disposable subscription safe to share with a channel or another swap. */
	async watchScriptHash(
		scriptHash: string,
		onChange: () => void
	): Promise<() => void> {
		const callback = (): void => onChange();
		await this.subscribeToScriptHash(scriptHash, callback);
		const entry = this.subscribedScriptHashes.get(scriptHash);
		if (!entry?.callbacks.has(callback))
			throw new Error('Script watch retired');
		this.scopedCallbacks.add(callback);
		return () => {
			this.scopedCallbacks.delete(callback);
			if (this.subscribedScriptHashes.get(scriptHash) !== entry) return;
			entry.callbacks.delete(callback);
			if (!entry.callbacks.size) this.unsubscribeScriptHash(scriptHash);
		};
	}

	private scriptDispatcher(callbacks: Set<() => void>): () => void {
		const generation = this.serverGeneration;
		return (): void => {
			// A delivery already in flight can outlive a server replacement.
			if (generation !== this.serverGeneration) return;
			// Snapshot: a callback may retire watches mid-dispatch.
			for (const callback of [...callbacks]) {
				try {
					callback();
				} catch {
					// One watcher must not starve the rest.
				}
			}
		};
	}

	async subscribeToScriptHash(
		scriptHash: string,
		onChange: () => void
	): Promise<void> {
		// Track for re-subscription on reconnect
		let entry = this.subscribedScriptHashes.get(scriptHash);
		if (!entry) {
			const callbacks = new Set<() => void>();
			entry = { callbacks, dispatcher: this.scriptDispatcher(callbacks) };
			this.subscribedScriptHashes.set(scriptHash, entry);
		}
		const hadCallback = entry.callbacks.has(onChange);
		entry.callbacks.add(onChange);
		let result;
		try {
			result = await this.withTimeout(
				this.electrum.subscribeToAddresses({
					scriptHashes: [scriptHash],
					onReceive: entry.dispatcher
				}),
				`subscribeToScriptHash(${scriptHash.slice(0, 8)}...)`
			);
		} catch (err) {
			this._rollbackScriptHashCallback(
				scriptHash,
				entry,
				onChange,
				hadCallback
			);
			throw err;
		}
		if (result.isErr()) {
			this._rollbackScriptHashCallback(
				scriptHash,
				entry,
				onChange,
				hadCallback
			);
			throw new Error(`Failed to subscribe to script hash: ${result.error}`);
		}
	}

	async getScriptHashHistory(
		scriptHash: string
	): Promise<Array<{ txid: string; height: number }>> {
		const read = (): ReturnType<Electrum['getAddressScriptHashesHistory']> =>
			this.withTimeout(
				this.electrum.getAddressScriptHashesHistory([scriptHash]),
				`getScriptHashHistory(${scriptHash.slice(0, 8)}...)`
			);
		// The client's short timer can expire while this thread is busy.
		// History returns its message directly, unlike listUnspent's JSON.
		let result = await read();
		for (
			let attempt = 1;
			attempt < 3 && result.isErr() && result.error.message === 'Timed Out.';
			attempt++
		) {
			result = await read();
		}
		if (result.isErr()) {
			throw new Error(`Failed to get script hash history: ${result.error}`);
		}

		// The request can be answered while its one script is not: a busy server,
		// or a history longer than it gives. Callers read an empty list as "no
		// such transaction", so that is an error and never one (#2440).
		const entry = result.value.data?.[0];
		if (!Array.isArray(entry?.result)) {
			const row = this.refusedHistories.get(scriptHash) ?? { times: 0 };
			this.refusedHistories.set(scriptHash, row);
			const script = scriptHash.slice(0, 8);
			// The server's words go into logs and into an answer to a peer.
			const reason = describeError(entry?.error ?? 'no answer').slice(0, 120);
			throw refusedHistory(
				new ChainBackendUnavailableError(
					`The server refused the history of script ${script}...: ${reason}`
				),
				row
			);
		}
		this.refusedHistories.delete(scriptHash);
		return entry.result.map((tx): { txid: string; height: number } => ({
			txid: tx.tx_hash,
			height: tx.height ?? 0
		}));
	}

	/**
	 * List unspent outputs for a script hash (Electrum
	 * blockchain.scripthash.listunspent). Used to recover funds that landed at
	 * non-wallet scripts the node controls, e.g. force-close sweeps paid to the
	 * funding-key fallback address.
	 */
	async listUnspent(scriptHash: string): Promise<
		Array<{
			txid: string;
			outputIndex: number;
			valueSat: number;
			height: number;
		}>
	> {
		// Don't probe a not-yet-open / dropped socket. The underlying
		// rn-electrum-client helper logs the raw rejection (a "Connection to
		// server lost" stack trace) to the console before resolving an error
		// Result, which is alarming noise during the startup connect window.
		// Fail fast with a clean error instead; callers treat this as
		// "nothing to do for now" and retry once connected.
		if (!this.electrum.connectedToElectrum) {
			throw new Error('Electrum not connected');
		}
		const read = () =>
			this.withTimeout(
				this.electrum.listUnspentAddressScriptHashes({
					addresses: {
						[scriptHash]: {
							index: 0,
							path: '',
							address: '',
							scriptHash,
							publicKey: ''
						}
					},
					// Callers read an empty list as "no such output".
					rejectFailedEntries: true
				}),
				`listUnspent(${scriptHash.slice(0, 8)}...)`
			);
		let result = await read();
		for (
			let attempt = 1;
			attempt < 3 && result.isErr() && result.error.message === '"Timed Out."';
			attempt++
		) {
			result = await read();
		}
		if (result.isErr()) {
			throw new Error(`Failed to list unspent: ${result.error}`);
		}
		return (result.value.utxos || []).map((u) => ({
			txid: u.tx_hash,
			outputIndex: u.tx_pos,
			valueSat: u.value,
			height: u.height
		}));
	}

	async getTransaction(txid: string): Promise<Buffer> {
		let result: Awaited<ReturnType<Electrum['getTransactions']>>;
		try {
			result = await this.withTimeout(
				this.electrum.getTransactions({
					txHashes: [{ tx_hash: txid }]
				}),
				`getTransaction(${txid.slice(0, 8)}...)`
			);
		} catch (e) {
			throw new ChainBackendUnavailableError(
				e instanceof Error ? e.message : String(e)
			);
		}
		if (result.isErr()) {
			throw new ChainBackendUnavailableError(
				`Failed to get transaction ${txid}: ${result.error}`
			);
		}

		// The client drops a request that timed out or lost its socket and hands
		// back no entry for it. A server that answered always leaves one, without
		// hex when it has no such transaction.
		const response = result.value;
		if (!response.data || response.data.length === 0) {
			throw new ChainBackendUnavailableError(
				`No answer for transaction ${txid}`
			);
		}

		const txData = response.data[0];
		const hex = txData.result?.hex;
		if (hex) return Buffer.from(hex, 'hex');
		// Only a server saying it has no such transaction is a miss. Any other
		// error in the entry, such as an overloaded server, has not said no.
		if (!this.electrum.transactionExists(txData)) {
			throw new Error(`No hex data for transaction ${txid}`);
		}
		throw new ChainBackendUnavailableError(
			`No hex data for transaction ${txid}`
		);
	}

	/** By server, once it said what it is. */
	private readonly misses = new Map<string, Misses>();

	private async missesOf(server: string): Promise<Misses> {
		let misses = this.misses.get(server);
		if (!misses) {
			let software: unknown;
			try {
				const features = await this.withTimeout(
					this.electrum.requestFromServer('server.features', []),
					'serverFeatures'
				);
				software = (features as { server_version?: unknown } | null)
					?.server_version;
			} catch (error) {
				// The client hands on as a text what a server says. An ElectrumX
				// knows the method, and says when it has no time for it.
				if (typeof error !== 'string' || BUSY.test(error)) throw error;
			}
			misses = new Misses(COUNTS_ERRORS.test(String(software)));
			this.misses.set(server, misses);
		}
		return misses;
	}

	async findTransactions(
		txids: readonly string[]
	): Promise<(Buffer | null | undefined)[]> {
		const misses = await this.missesOf(this.electrum.connectedServer);
		const asked = txids.slice(0, misses.take(txids.length));
		if (!asked.length) return [];
		const answers = await this.withTimeout(
			this.electrum.requestRawTransactions(asked),
			`findTransactions(${asked.length})`
		);
		return answers.map(({ hex, error }) => {
			if (!hex)
				return NO_SUCH_TRANSACTION.test(describeError(error))
					? null
					: undefined;
			misses.giveBack();
			return Buffer.from(hex, 'hex');
		});
	}

	/** For the servers that give no transaction in the verbose form. */
	private readonly places = new Map<string, TransactionPlaces>();

	/**
	 * The server says how deep a transaction is, which its place in a block
	 * bears out. One without the verbose form is asked for the block itself.
	 */
	async getTransactionHeight(
		txid: string,
		hints?: IPlaceHints
	): Promise<number | null | undefined> {
		const server = this.electrum.connectedServer;
		let places = this.places.get(server);
		if (!places)
			try {
				return await this.heightByDepth(txid);
			} catch (error) {
				const said = typeof error === 'string' ? error : '';
				if (NO_SUCH_TRANSACTION.test(said)) return null;
				if (!NO_VERBOSE_FORM.test(said)) throw error;
				places = new TransactionPlaces((id, heights) =>
					this.withTimeout(
						Promise.all(heights.map((height) => this.placeAt(id, height))),
						`placesOf(${id.slice(0, 8)}...)`
					)
				);
				this.places.set(server, places);
			}
		const { height: tip } = this.electrum.getBlockHeader();
		const height = await places.find(txid, tip, hints);
		if (height !== null) return height;
		// In no block: in the mempool, or nowhere.
		const [raw] = await this.findTransactions([txid]);
		return raw ? 0 : raw;
	}

	private async heightByDepth(txid: string): Promise<number | undefined> {
		const details = (await this.withTimeout(
			this.electrum.requestFromServer('blockchain.transaction.get', [
				txid,
				true
			]),
			`getTransactionHeight(${txid.slice(0, 8)}...)`
		)) as { txid?: unknown; confirmations?: unknown } | null;
		if (details?.txid !== txid) return undefined;
		const depth = Number(details.confirmations ?? 0);
		if (depth === 0) return 0;
		const { height: tip } = this.electrum.getBlockHeader();
		// The server can be a block ahead of this wallet, or behind it.
		for (const height of [0, 1, -1].map((off) => tip - depth + 1 + off))
			try {
				await this.withTimeout(
					this.placeAt(txid, height),
					`placeAt(${txid.slice(0, 8)}...)`
				);
				return height;
			} catch {
				// Not in that block.
			}
		return undefined;
	}

	private async placeAt(txid: string, height: number): Promise<PlaceAnswer> {
		try {
			const answer = await this.electrum.requestFromServer(
				'blockchain.transaction.get_merkle',
				[txid, height]
			);
			positionIn(answer as IMerkleAnswer, txid, height);
			return 'here';
		} catch (error) {
			const said = typeof error === 'string' ? error : '';
			if (IN_ANOTHER_BLOCK.test(said)) return 'elsewhere';
			if (IN_NO_BLOCK.test(said)) return 'none';
			throw error;
		}
	}

	async getAssetSpliceInclusion(
		txid: string,
		height: number,
		recovery?: IAssetSpliceInclusionRecovery
	): Promise<IAssetSpliceAnchor> {
		const source = this.electrum;
		const network = source.electrumNetwork;
		const rule = fundingProofRule(this, network);
		if (!rule)
			throw new Error(
				'Asset splice inclusion requires a regtest or mainnet backend'
			);
		if (rule.realBlocks)
			return this.fundingProofs.prove(txid, height, rule.headerFloor);
		const generation = this.serverGeneration;
		const tip = { ...source.getBlockHeader() };
		let active = true;
		const assertCurrent = () => {
			const current = source.getBlockHeader();
			if (
				!active ||
				generation !== this.serverGeneration ||
				source.electrumNetwork !== network ||
				current.height !== tip.height ||
				current.hash !== tip.hash ||
				current.hex !== tip.hex
			)
				throw new AssetSpliceTipChangedError();
		};
		try {
			const result = await this.withTimeout(
				verifyAssetSpliceInclusion(
					txid,
					height,
					tip,
					async (requested): Promise<string> => {
						const answer = await source.getBlockHex({ height: requested });
						// No answer: the chain is unavailable for this lookup (#2383).
						if (answer.isErr())
							throw unansweredRead(
								new ChainBackendUnavailableError(
									'Asset splice header unavailable'
								)
							);
						return answer.value;
					},
					() => source.getTransactionMerkle({ tx_hash: txid, height }),
					assertCurrent,
					recovery
				),
				'getAssetSpliceInclusion'
			);
			assertCurrent();
			return result;
		} finally {
			active = false;
		}
	}

	/** The floor of the rules for real blocks, or undefined where they do not run. */
	private realBlockFloor(): number | undefined {
		const rule = fundingProofRule(this, this.electrum.electrumNetwork);
		return rule?.realBlocks ? rule.headerFloor : undefined;
	}

	provesBlocks(): boolean {
		return this.realBlockFloor() !== undefined;
	}

	proveBlocks(blocks: readonly IBlockQuestion[]): Promise<BlockAnswer[]> {
		return this.blockProofs.prove(blocks);
	}

	async getTransactionMerkleProof(
		txid: string,
		height: number
	): Promise<{ blockHeight: number; txIndex: number }> {
		const res: IMerkleAnswer | null | undefined = await this.withTimeout(
			this.electrum.getTransactionMerkle({ tx_hash: txid, height }),
			`getTransactionMerkleProof(${txid.slice(0, 8)}...)`
		);
		if (res?.error) {
			throw new Error(
				`Failed to get merkle proof for ${txid}: ${describeError(res.data)}`
			);
		}
		return {
			blockHeight: height,
			txIndex: positionIn(res, txid, height)
		};
	}

	/**
	 * Estimate fee rate in sat/vByte for a given confirmation target.
	 * Uses the wallet's fee estimates (sourced from mempool.space or fallback).
	 * Returns -1 if unavailable.
	 */
	async estimateFee(targetBlocks: number): Promise<number> {
		try {
			const wallet = this.electrum.wallet;
			if (!wallet) return -1;
			const fees = wallet.feeEstimates;
			if (!fees) return -1;
			const rate = fees[feeTier(targetBlocks)];
			return rate > 0 ? rate : -1;
		} catch {
			return -1;
		}
	}

	/** The wallet's last estimate for a confirmation target that a server gave. */
	lastEstimate(targetBlocks: number): IFeeEstimate | null {
		const fees = this.electrum.wallet?.lastFeeEstimates();
		const satPerVbyte = fees?.[feeTier(targetBlocks)] ?? 0;
		return fees && satPerVbyte > 0
			? { satPerVbyte, timestamp: fees.timestamp }
			: null;
	}

	async broadcastTransaction(rawTxHex: string): Promise<string> {
		const result = await this.withTimeout(
			this.electrum.broadcastTransaction({
				rawTx: rawTxHex,
				subscribeToOutputAddress: false
			}),
			'broadcastTransaction'
		);
		if (result.isErr()) {
			throw new Error(`Failed to broadcast transaction: ${result.error}`);
		}

		return result.value;
	}

	/**
	 * The server names the method from protocol 1.6 on. Some take it before
	 * that, so it is asked, and one that does not know it says so. A request
	 * that failed is marked, as it is no word on the two.
	 */
	async broadcastPackage(rawTxHexes: string[]): Promise<boolean> {
		let answer: unknown;
		try {
			answer = await this.withTimeout(
				this.electrum.requestFromServer(
					'blockchain.transaction.broadcast_package',
					[rawTxHexes]
				),
				'broadcastPackage'
			);
		} catch (error) {
			const text = error instanceof Error ? error.message : String(error);
			if (UNKNOWN_METHOD.test(text)) return false;
			throw unansweredRead(new Error(`Failed to broadcast package: ${text}`));
		}
		const refusal = packageRefusal(answer);
		if (refusal !== undefined)
			throw new Error(`Failed to broadcast package: ${refusal}`);
		return true;
	}
}
