/**
 * One side of a plain final channel over a chain of its own that outlives the
 * node, block by block: what the wallet hands to the server, what the server
 * answers, and what the application is told. The server can refuse, forget,
 * and leave a script's reads without an answer.
 */
import { payments as scripts, Transaction } from 'bitcoinjs-lib';
import type { IFinalOpeningMessage } from '../../../src/lightning/channel/final-opening-runtime';
import { computeScriptHash } from '../../../src/lightning/chain/chain-watcher';
import { refusedHistory } from '../../../src/lightning/chain/unanswered-read';
import { sha256 } from '../../../src/lightning/crypto/provider';
import {
	encodeUpdateAddHtlcMessage,
	encodeUpdateFulfillHtlcMessage
} from '../../../src/lightning/message/channel-update';
import { MessageType } from '../../../src/lightning/message/types';
import type {
	IFundingProvider,
	INodeConfig
} from '../../../src/lightning/node/types';
import type { SqliteStorage } from '../../../src/lightning/storage/sqlite-storage';
import { TestChain, type TestChainBackend } from './auxiliary-chain';
import { chainWallet, type IChainWallet } from './auxiliary-fee-wallet';
import { plainTypePair, type Scratch } from './channel-type-pairs';
import { plainRounds } from './channel-type-record';
import { records } from './final-network';
import { plainUpdates, plainWire } from './final-plain-wire';
import { SetEstimate } from './final-rates';
import { startNode, type IStartedNode } from './final-start';
import type { Side } from './final-update-pair';

/** The height a world begins at. Its channel's funding has 94 confirmations. */
export const START = 200;
export const FUNDED_AT = 107;

/** A payment that is open when the world begins. */
export interface IOpenPayment {
	/** The peer offered it; else this side did. */
	received?: boolean;
	/** The peer offered it, and this side holds it without its preimage. */
	held?: boolean;
	sat: number;
	expiry: number;
}

export interface IExitWorldOptions {
	/** Whether the wallet runs under mainnet's rules. */
	rules: boolean;
	payments?: readonly IOpenPayment[];
	/** The fee wallet's confirmed coins, in sats (default ten of 200,000). */
	coins?: readonly number[];
	/** The server's estimate for 6 blocks, in sat/vB (default 1). */
	estimate?: number;
	/** No block has the channel's funding yet, and the server does not know it. */
	unfunded?: boolean;
}

/** One line of what happened: a send with its answer, or a word to the application. */
export interface IExitEvent {
	height: number;
	/** What was sent, by name, or the code the application got. */
	what: string;
	txid?: string;
	/** The server's answer, or the application's message. */
	said: string;
	tx?: Transaction;
	/** What the transaction pays, in sats, when its inputs are known. */
	fee?: number;
}

export const preimageOf = (n: number): Buffer => Buffer.alloc(32, 50 + n);

export const idle = async (): Promise<void> => {
	for (let i = 0; i < 400; i++)
		await new Promise((done): NodeJS.Immediate => setImmediate(done));
};

type ChainInside = {
	spentBy: Map<string, string>;
	outputs: Map<string, unknown>;
	byScript: Map<string, Set<string>>;
	announce(scripts: Iterable<string>, block: boolean): void;
	index(tx: Transaction, height: number): string[];
};

const idOf = (tx: Transaction): string => tx.getId();

/** The transactions that were sent, by name. */
export const sent = (events: readonly IExitEvent[]): string[] =>
	events.filter((e): boolean => !!e.txid).map(({ what }): string => what);

/** The heights at which `name` was sent. */
export const sentAt = (events: readonly IExitEvent[], name: string): number[] =>
	events
		.filter((e): boolean => !!e.txid && e.what === name)
		.map(({ height }): number => height);

/** What the application was told, with the height. */
export const told = (events: readonly IExitEvent[]): string[] =>
	events
		.filter((e): boolean => !e.txid)
		.map(({ height, what, said }): string => `${height} ${what}: ${said}`);

/** The wallets a world is built on. */
export interface IExitPair {
	id: string;
	stores: readonly SqliteStorage[];
	sides: readonly Side[];
	/** Close side i's wallet and open it again from its file. */
	restart(i: 0): SqliteStorage;
}

export class ExitWorld {
	readonly chain = new TestChain();
	readonly events: IExitEvent[] = [];
	/** The structured log's lines about channels. */
	readonly logs: { action: string; data: Record<string, unknown> }[] = [];
	readonly estimate: SetEstimate;
	readonly fees: IChainWallet;
	readonly id: string;
	readonly funding: Transaction;
	/** Each side's commitment with the payments, and the peer's before them. */
	readonly ours: Transaction;
	readonly peers: Transaction;
	readonly peersOld: Transaction;
	/** What the server answers to a transaction, in place of taking it. */
	refuse?: (tx: Transaction) => string | undefined;
	/** The scripts whose reads have no answer, by read. */
	readonly unread = new Map<string, Set<string>>();
	/** Every read fails, as without a connection. */
	outage = false;
	/** The reads the server was asked for, by name, since the last `asked()`. */
	private reads = new Map<string, number>();
	started?: IStartedNode;
	/** The transactions the events name, with what a test adds. */
	readonly known: [string, Transaction][];

	constructor(
		readonly pair: IExitPair,
		private readonly options: IExitWorldOptions
	) {
		const { id, stores, sides } = pair;
		const { payments = [], coins = Array<number>(10).fill(200_000) } = options;
		this.id = id;
		this.estimate = new SetEstimate(options.estimate ?? 1);
		const exit = (i: 0 | 1): Transaction =>
			Transaction.fromBuffer(stores[i].loadFinalFundingExits(id)[0].exit);
		this.peersOld = exit(1);
		const wire = plainUpdates(stores, sides, id);
		const next = [0n, 0n];
		const settled: [bigint, number][] = [];
		const kept: [bigint, number][] = [];
		for (const [n, { received, held, sat, expiry }] of payments.entries()) {
			const from = received ? 1 : 0;
			const htlc = next[from]++;
			wire.stage(
				from,
				MessageType.UPDATE_ADD_HTLC,
				encodeUpdateAddHtlcMessage({
					channelId: Buffer.from(id, 'hex'),
					id: htlc,
					amountMsat: BigInt(sat) * 1000n,
					paymentHash: sha256(preimageOf(n)),
					cltvExpiry: expiry,
					onionRoutingPacket: Buffer.alloc(1366)
				})
			);
			if (received) (held ? kept : settled).push([htlc, n]);
		}
		if (payments.length) {
			// The offerer signs first, and its own commitment takes its payment last.
			const received = settled.length + kept.length;
			if (received < payments.length) wire.exchange(0);
			wire.exchange(1);
			if (received) wire.exchange(0);
			wire.deliver();
		}
		// This side released these preimages, and the peer has not answered.
		for (const [htlc, n] of settled)
			stores[0].stageFinalHtlcUpdate(
				id,
				'local',
				MessageType.UPDATE_FULFILL_HTLC,
				encodeUpdateFulfillHtlcMessage({
					channelId: Buffer.from(id, 'hex'),
					id: htlc,
					paymentPreimage: preimageOf(n)
				})
			);
		this.ours = exit(0);
		this.peers = exit(1);
		this.funding = Transaction.fromHex(
			stores[0].loadFinalOpening(id)!.fundingTxHex
		);
		this.known = [
			['the funding', this.funding],
			['our commitment', this.ours],
			["the peer's commitment", this.peers],
			["the peer's old commitment", this.peersOld]
		];
		this.chain.height = FUNDED_AT;
		if (!options.unfunded) this.chain.seed(this.funding);
		this.fees = chainWallet(this.chain, 'exit world');
		for (const coin of coins) this.fees.fund(coin);
		this.chain.height = START;
	}

	get store(): SqliteStorage {
		return this.pair.stores[0];
	}

	private get inside(): ChainInside {
		return this.chain as unknown as ChainInside;
	}

	/**
	 * Splice 10,500 sats out, before the start. Both sides hold the child, and
	 * with `lock` both have moved to it. The chain does not know it.
	 */
	async splice(lock = false): Promise<Transaction> {
		const { stores, sides } = this.pair;
		const wire = plainWire(stores, sides, this.id);
		const child = await wire.spliceOut();
		if (lock) wire.adopt(child);
		wire.destroy();
		const exit = this.store
			.loadFinalFundingExits(this.id)
			.map(({ exit: raw }) => Transaction.fromBuffer(raw))
			.find((tx) => tx.ins[0].hash.equals(child.getHash()))!;
		this.known.push(['the splice', child], ["the splice's commitment", exit]);
		return child;
	}

	/**
	 * Close with the other side, before the start: the transaction that each
	 * side asked for, at its own feerate (sat/kw), signed by both.
	 */
	closeTogether(feerates: readonly [number, number]): Transaction[] {
		const { stores, sides } = this.pair;
		const closes: Transaction[] = [];
		const queue: { to: number; message?: IFinalOpeningMessage }[] = [{ to: 0 }];
		for (let next = queue.shift(); next; next = queue.shift()) {
			const { to, message } = next;
			const { messages, transaction } = stores[to].finalSimpleCloseStep(
				this.id,
				sides[to].root,
				{
					script: scripts.p2wpkh({
						pubkey: sides[to].keys.channelBasepoints.paymentBasepoint
					}).output!,
					blockHeight: START,
					feeratePerKw: feerates[to],
					...(message ? { message } : { start: true })
				}
			);
			if (transaction) closes[to] = Transaction.fromBuffer(transaction);
			for (const each of messages) queue.push({ to: 1 - to, message: each });
		}
		this.known.push(['our close', closes[0]], ["the peer's close", closes[1]]);
		return closes;
	}

	/** What was sent, by its id. */
	private readonly names = new Map<string, string>();

	/** The name of a transaction, or of what its first input spends. */
	private nameOf(tx: Transaction): string {
		for (const [name, of] of this.known) this.names.set(idOf(of), name);
		const [{ hash, index }] = tx.ins;
		const from = Buffer.from(hash).reverse().toString('hex');
		const name =
			this.names.get(idOf(tx)) ??
			`spend of output ${index} of ${this.names.get(from) ?? from}`;
		this.names.set(idOf(tx), name);
		return name;
	}

	/** Start the node over the wallet as it is on disk. The chain goes on from where it was. */
	async start(extra: Partial<INodeConfig> = {}): Promise<void> {
		const store = this.started ? this.pair.restart(0) : this.store;
		if (this.options.rules) records().turnOnMainnetRules(store);
		const coins = this.fees.provider(false);
		const node = await startNode(
			store,
			this.pair.sides[0].root,
			undefined,
			this.chain,
			{
				feeEstimator: this.estimate,
				...extra,
				beforeRestore: (built): void => {
					// The wallet is bound to the provider it was given: its calls
					// for coins go to the fee wallet.
					const { fundingProvider } = built as unknown as {
						fundingProvider: Partial<IFundingProvider>;
					};
					Object.assign(fundingProvider, {
						selectFeeBumpInputs: coins.selectFeeBumpInputs.bind(coins),
						restoreFeeBumpInputs: coins.restoreFeeBumpInputs.bind(coins),
						pledgeTransactionInputs: coins.pledgeTransactionInputs.bind(coins)
					});
					built.on('log', ({ category, action, data }): void => {
						if (category === 'channel') this.logs.push({ action, data });
					});
					built.on('node:error', ({ code, message }): void => {
						this.events.push({
							height: this.chain.height,
							what: code,
							said: message
						});
					});
				}
			}
		);
		this.started = node;
		this.fees.attach(node.backend);
		this.listen(node.backend);
		await node.node.startChainWatcher();
		await idle();
	}

	private listen(backend: TestChainBackend): void {
		const take = backend.broadcastTransaction.bind(backend);
		backend.broadcastTransaction = async (hex): Promise<string> => {
			const tx = Transaction.fromHex(hex);
			const event: IExitEvent = {
				height: this.chain.height,
				what: this.nameOf(tx),
				txid: tx.getId(),
				said: 'taken',
				tx
			};
			const values = tx.ins.map((input): number | undefined => {
				const from = Buffer.from(input.hash).reverse().toString('hex');
				return this.chain.transaction(from)?.outs[input.index].value;
			});
			if (values.every((v): v is number => v !== undefined))
				event.fee =
					values.reduce((a, v): number => a + v, 0) -
					tx.outs.reduce((a, o): number => a + o.value, 0);
			this.events.push(event);
			try {
				const refused = this.refuse?.(tx);
				if (refused) throw new Error(refused);
				if (this.options.unfunded && idOf(tx) === idOf(this.funding)) {
					// Its input is made up, so this chain cannot judge it.
					this.inside.index(tx, 0);
					this.chain.mempool.set(idOf(tx), { tx, fee: 500, vsize: 220 });
					return idOf(tx);
				}
				return await take(hex);
			} catch (error) {
				event.said = 'refused: ' + (error as Error).message;
				throw error;
			}
		};
		const inside = backend as unknown as Record<
			string,
			(...args: unknown[]) => Promise<unknown>
		>;
		for (const read of [
			'listUnspent',
			'getScriptHashHistory',
			'subscribeToScriptHash',
			'getTransaction'
		]) {
			const answer = inside[read].bind(backend);
			inside[read] = async (...args): Promise<unknown> => {
				this.reads.set(read, (this.reads.get(read) ?? 0) + 1);
				if (this.outage) throw new Error('no connection');
				if (this.unread.get(read)?.has(String(args[0]))) {
					const error = new Error('no answer for this script');
					// The Electrum backend marks a history that the server refused.
					throw read === 'getScriptHashHistory'
						? refusedHistory(error, { times: 0 })
						: error;
				}
				return answer(...args);
			};
		}
	}

	stop(): void {
		this.started?.close();
	}

	/** `n` blocks without this wallet's transactions, each heard. */
	async block(n = 1): Promise<void> {
		for (let i = 0; i < n; i++) {
			this.chain.height += 1;
			this.inside.announce([], true);
			await idle();
		}
	}

	/** Mine what waits in the server's mempool, with `tx`. */
	async mine(tx?: Transaction): Promise<void> {
		this.chain.mine(tx);
		await idle();
	}

	/** The header subscription comes back at the same height, as from another server. */
	async reconnect(): Promise<void> {
		this.inside.announce([], true);
		await idle();
	}

	/** The watcher's timer, a minute after the start and each minute after. */
	async minute(): Promise<void> {
		const { chainWatcher } = this.started!.node as unknown as {
			chainWatcher: { _recheckTimer: { _onTimeout(): void } };
		};
		chainWatcher._recheckTimer._onTimeout();
		await idle();
	}

	/** The peer settles the payment that this side offered, off the chain. */
	settle(n: number): void {
		const { stores, sides } = this.pair;
		const wire = plainUpdates(stores, sides, this.id);
		wire.stage(
			1,
			MessageType.UPDATE_FULFILL_HTLC,
			encodeUpdateFulfillHtlcMessage({
				channelId: Buffer.from(this.id, 'hex'),
				id: 0n,
				paymentPreimage: preimageOf(n)
			})
		);
		wire.exchange(1);
		wire.exchange(0);
	}

	/** Put a transaction in the block of this height. */
	inBlock(tx: Transaction, height: number): void {
		const now = this.chain.height;
		this.chain.height = height;
		this.chain.seed(tx);
		this.chain.height = now;
		for (const { hash, index } of tx.ins)
			this.inside.spentBy.set(
				Buffer.from(hash).reverse().toString('hex') + ':' + index,
				idOf(tx)
			);
	}

	/** The owner closes the channel by force. */
	forceClose(): { ok: boolean; error?: string } {
		const { ok, error } = this.started!.node.forceCloseChannel(
			Buffer.from(this.id, 'hex'),
			Buffer.concat([Buffer.of(0, 20), Buffer.alloc(20, 7)])
		);
		return error === undefined ? { ok } : { ok, error };
	}

	/** Drop a transaction that waits, or that a reorganisation takes out of its block. */
	forget(txid: string): void {
		const { spentBy, outputs, byScript } = this.inside;
		const { tx } = (this.chain.mempool.get(txid) ??
			this.chain.confirmed.get(txid))!;
		this.chain.mempool.delete(txid);
		this.chain.confirmed.delete(txid);
		for (const [point, by] of spentBy) if (by === txid) spentBy.delete(point);
		for (const index of tx.outs.keys()) outputs.delete(txid + ':' + index);
		for (const known of byScript.values()) known.delete(txid);
	}

	/** Leave these reads of output `index` of `tx` without an answer from now on. */
	leaveUnread(
		tx: Transaction,
		index: number,
		reads: readonly string[] = ['listUnspent', 'getScriptHashHistory']
	): void {
		for (const read of reads) {
			const unread = this.unread.get(read) ?? new Set();
			unread.add(computeScriptHash(tx.outs[index].script));
			this.unread.set(read, unread);
		}
	}

	/** Answer every read again. */
	answerAll(): void {
		this.unread.clear();
	}

	/** The spend of the output of `tx` that holds `value`, by name. */
	claimOf(tx: Transaction, value: number): string {
		const at = tx.outs.map((out): number => out.value);
		if (at.filter((v): boolean => v === value).length !== 1)
			throw new Error(`fixture: ${value} is not one output of ${at.join()}`);
		return `spend of output ${at.indexOf(value)} of ${this.nameOf(tx)}`;
	}

	/** The output of the funding transaction that funds the channel. */
	get fundingIndex(): number {
		return this.store.loadFinalOpening(this.id)!.fundingOutputIndex;
	}

	/** What happened since the last call. */
	take(): IExitEvent[] {
		return this.events.splice(0);
	}

	/** The transactions sent since the last call, by name. */
	sends(): string[] {
		return sent(this.take());
	}

	/** The reads the server was asked for since the last call. */
	asked(): Record<string, number> {
		const asked = Object.fromEntries(this.reads);
		this.reads = new Map();
		return asked;
	}
}

/** A ready channel of 140,000 sats, 90,000 of them this side's, after one round. */
export function exitWorld(s: Scratch, options: IExitWorldOptions): ExitWorld {
	const pair = plainTypePair(s);
	plainRounds(pair.devices, pair.id, 1);
	const world = new ExitWorld(pair, options);
	s.closing((): void => world.stop());
	return world;
}
