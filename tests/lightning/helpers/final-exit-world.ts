/**
 * One side of a plain final channel over a chain of its own that outlives the
 * node, block by block: what the wallet hands to the server, what the server
 * answers, and what the application is told. The server can refuse, forget,
 * and leave a script's reads without an answer.
 */
import { payments as scripts, Transaction } from 'bitcoinjs-lib';
import type { IFinalOpeningMessage } from '../../../src/lightning/channel/final-opening-runtime';
import { computeScriptHash } from '../../../src/lightning/chain/chain-watcher';
import type { IPlaceHints } from '../../../src/lightning/chain/transaction-places';
import {
	refusedHistory,
	unansweredRead
} from '../../../src/lightning/chain/unanswered-read';
import { sha256 } from '../../../src/lightning/crypto/provider';
import {
	encodeUpdateAddHtlcMessage,
	encodeUpdateFeeMessage,
	encodeUpdateFulfillHtlcMessage
} from '../../../src/lightning/message/channel-update';
import { MessageType } from '../../../src/lightning/message/types';
import type { LightningNode } from '../../../src/lightning/node/lightning-node';
import type {
	IChannelInfo,
	IFundingProvider,
	INodeConfig
} from '../../../src/lightning/node/types';
import type { IAssetSpliceAnchor } from '../../../src/lightning/channel/asset-splice-lock';
import { finalBranchReaders } from '../../../src/lightning/storage/final-branch-readers';
import { SqliteStorage } from '../../../src/lightning/storage/sqlite-storage';
import { WalletFundingProvider } from '../../../src/lightning/wallet/wallet-funding-provider';
import { peersHaveSpoken } from './asset-conversion-node';
import {
	electrumScriptHash,
	TestChain,
	type TestChainBackend
} from './auxiliary-chain';
import { chainWallet, type IChainWallet } from './auxiliary-fee-wallet';
import { plainTypePair, type Scratch } from './channel-type-pairs';
import { plainRounds } from './channel-type-record';
import type { FinalGeneration } from './final-generation';
import { records } from './final-network';
import { plainUpdates, plainWire } from './final-plain-wire';
import { SetEstimate } from './final-rates';
import { startNode, type IStartedNode } from './final-start';
import type { Side } from './final-update-pair';
import type { IReleasedFinal } from './released-final';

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
	/** Of its preimage (default its place): equal parts of one payment have the same. */
	n?: number;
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
	/** The server takes two transactions at once, or does not know how to. */
	packages?: 'taken' | 'unknown';
	/** The server can be asked for transactions by their txid. */
	byTxid?: boolean;
	/** What both commitments pay, in sat/kw (default 300). */
	feeratePerKw?: number;
	/** The heights of the funding's block and of the start (default `FUNDED_AT` and `START`). */
	at?: { funded: number; start: number };
	/** The wallet's provider keeps the inputs of openings and splices, as the daemon's does. */
	reserves?: boolean;
	/** Of the wallets that `exitWorld` makes (default 6). Those of 1 and 3 have no updates, and no record of their claims. */
	generation?: FinalGeneration;
	/**
	 * The peer has not spoken since the start, and an exit for the time limit of
	 * a payment waits for its word. By default it has.
	 */
	peerAway?: true;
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

/** What an anchor of a commitment holds, in sats, and nothing else here does. */
const ANCHOR = 330;

/**
 * A rate as the tests compare it. A signature can come out a byte or two
 * shorter than the one that is paid for, which moves the third digit.
 */
export const twoDigits = (rate: number): number => Number(rate.toPrecision(2));

/** The transactions that were sent, by name. */
export const sent = (events: readonly IExitEvent[]): string[] =>
	events.filter((e): boolean => !!e.txid).map(({ what }): string => what);

/** The heights at which `name` was sent. */
export const sentAt = (events: readonly IExitEvent[], name: string): number[] =>
	events
		.filter((e): boolean => !!e.txid && e.what === name)
		.map(({ height }): number => height);

/** The transaction that a world knows by `name`. */
export const named = (
	{ known }: { known: readonly [string, Transaction][] },
	name: string
): Transaction => known.find(([each]): boolean => each === name)![1];

/** What the application was told, with the height. */
export const told = (events: readonly IExitEvent[]): string[] =>
	events
		.filter((e): boolean => !e.txid)
		.map(({ height, what, said }): string => `${height} ${what}: ${said}`);

/** The wallet's coins that are set aside. */
export const frozen = (w: ExitWorld): string[] =>
	w.fees.wallet.listFrozenUtxos!().map((u) => `${u.tx_hash}:${u.tx_pos}`);

/** A transaction of somebody else, or of this wallet elsewhere, that spends these. */
export const spendOf = (...outpoints: string[]): Transaction => {
	const tx = new Transaction();
	tx.version = 2;
	for (const outpoint of outpoints) {
		const [txid, index] = outpoint.split(':');
		tx.addInput(Buffer.from(txid, 'hex').reverse(), Number(index));
	}
	tx.addOutput(Buffer.concat([Buffer.of(0, 20), Buffer.alloc(20, 9)]), 900);
	return tx;
};

/** The coins that an opening of so much is given now. */
export const given = (w: ExitWorld, sats: bigint): Promise<string[]> =>
	w.provider.selectDualFundingInputs(sats, 253, true).then(
		({ inputs }) =>
			inputs.map(
				({ prevTx, prevOutputIndex }) =>
					idOf(Transaction.fromBuffer(prevTx)) + ':' + prevOutputIndex
			),
		(): string[] => []
	);

/**
 * A node, running or about to start, with an ordinary channel whose signed
 * funding is this one. The server does not have it, so only its pledge keeps
 * the coins that it spends from another.
 */
export const owing =
	(funding: Transaction) =>
	(built: LightningNode): void => {
		const node = built as unknown as Record<string, () => unknown> & {
			channelManager: { listChannels(): unknown[] };
		};
		const channel = {
			getFullState: (): unknown => ({
				fundingTxid: funding.getHash(),
				pendingFundingTxHex: funding.toHex(),
				channelId: Buffer.alloc(32, 7),
				state: 'AWAITING_FUNDING_CONFIRMED'
			}),
			heldSpliceTxids: (): string[] => []
		};
		// The rest of the node would ask more of a channel than its state.
		const list = node.channelManager.listChannels.bind(node.channelManager);
		let asked = false;
		node.channelManager.listChannels = (): unknown[] =>
			asked ? [...list(), channel] : list();
		for (const name of ['retryPendingFundingBroadcasts', 'coinsOwed']) {
			const run = node[name].bind(built);
			node[name] = (...args): unknown => {
				const before = asked;
				asked = true;
				try {
					return run(...args);
				} finally {
					asked = before;
				}
			};
		}
	};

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
	/** The same for each transaction of two that go at once. */
	refusePackage?: (tx: Transaction) => string | undefined;
	/** What the server's mempool asks of a transaction, or of two at once, in sat/vB. */
	floor = 0;
	/** What a block asks of a transaction, in sat/vB: of a parent with its child, what the two pay. */
	blockRate = 0;
	/** Whether the server keeps two that it took at once. */
	keepsPackages = true;
	/** Whether two at once have no answer, as from a server that closes the connection at the method. */
	silent = false;
	/** The scripts whose reads have no answer, by read. */
	readonly unread = new Map<string, Set<string>>();
	/** Every read fails, as without a connection. */
	outage = false;
	/** What the backend answers when it is asked to prove that a block has a transaction. Without it there is no such proof. */
	proof?: (txid: string, height: number) => Promise<IAssetSpliceAnchor>;
	/** The txids that the server was asked for, by message. */
	readonly questions: string[][] = [];
	/** The transactions whose block the server was asked for. */
	readonly places: ({ txid: string } & IPlaceHints)[] = [];
	/** The reads the server was asked for, by name, since the last `asked()`. */
	private reads = new Map<string, number>();
	started?: IStartedNode;
	/** The provider over the fee wallet that the node of this run was given. */
	provider!: WalletFundingProvider;
	/** Called with each node before it restores. */
	prepare?: (built: LightningNode) => void;
	/** The earlier release that runs the wallet now. */
	private older?: IReleasedFinal;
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
		for (const [place, payment] of payments.entries()) {
			const { received, held, sat, expiry, n = place } = payment;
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
		if (options.feeratePerKw) {
			wire.stage(
				0,
				MessageType.UPDATE_FEE,
				encodeUpdateFeeMessage({
					channelId: Buffer.from(id, 'hex'),
					feeratePerKw: options.feeratePerKw
				})
			);
			wire.exchange(0);
			wire.exchange(1);
		}
		for (const [htlc, n] of settled) this.release(htlc, n);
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
		const at = options.at ?? { funded: FUNDED_AT, start: START };
		this.chain.height = at.funded;
		if (!options.unfunded) this.chain.seed(this.funding);
		this.fees = chainWallet(this.chain, 'exit world');
		for (const coin of coins) this.fees.fund(coin);
		this.chain.height = at.start;
	}

	get store(): SqliteStorage {
		return this.pair.stores[0];
	}

	/** This side releases the preimage of payment `n`, `htlc` of the peer's, and the peer does not answer. */
	release(htlc: bigint, n: number): void {
		this.store.stageFinalHtlcUpdate(
			this.id,
			'local',
			MessageType.UPDATE_FULFILL_HTLC,
			encodeUpdateFulfillHtlcMessage({
				channelId: Buffer.from(this.id, 'hex'),
				id: htlc,
				paymentPreimage: preimageOf(n)
			})
		);
	}

	private get inside(): ChainInside {
		return this.chain as unknown as ChainInside;
	}

	/**
	 * Splice 10,500 sats out, before the start, or these coins of the wallet in.
	 * Both sides hold the child, and with `lock` both have moved to it. The chain
	 * does not know it.
	 */
	async splice(
		lock = false,
		coins?: readonly Transaction[],
		locktime?: number
	): Promise<Transaction> {
		const { stores, sides } = this.pair;
		const wire = plainWire(stores, sides, this.id);
		const child = await (coins
			? wire.spliceIn(coins, this.fees.sign)
			: wire.spliceOut(locktime));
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
		const parent = this.known.find(([, of]) => idOf(of) === from)?.[1];
		const name =
			this.names.get(idOf(tx)) ??
			(parent?.outs[index].value === ANCHOR
				? `child of ${this.names.get(from)}`
				: `spend of output ${index} of ${this.names.get(from) ?? from}`);
		this.names.set(idOf(tx), name);
		return name;
	}

	/** Close this side's wallet, which a release has or is to have open, and open it again. */
	private reopened(release?: IReleasedFinal): SqliteStorage {
		const { stores, sides } = this.pair;
		const { name } = (this.store as unknown as { db: { name: string } }).db;
		this.store.close();
		const { SqliteStorage: Storage } = release ?? { SqliteStorage };
		const store = Storage.openFinalWallet(name, sides[0].binding);
		(stores as SqliteStorage[])[0] = store;
		return store;
	}

	/**
	 * Start the node over the wallet as it is on disk. The chain goes on from
	 * where it was. `look` is called before anything is read from it. `release`
	 * runs it in place of this version.
	 */
	async start(
		extra: Partial<INodeConfig> = {},
		look?: () => void,
		release?: IReleasedFinal
	): Promise<void> {
		const store =
			release || this.older
				? this.reopened(release)
				: this.started
				? this.pair.restart(0)
				: this.store;
		this.older = release;
		if (this.options.rules) records().turnOnMainnetRules(store);
		const coins = (this.provider = this.options.reserves
			? new WalletFundingProvider(this.fees.wallet, {
					finalOpeningCandidates: () =>
						finalBranchReaders(store)!.fundableOpenings?.() ??
						store.loadFinalOpenings(),
					finalSpliceOutpoints: () => store.loadFinalSpliceWalletOutpoints()
			  })
			: this.fees.provider(false));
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
						pledgeTransactionInputs: coins.pledgeTransactionInputs.bind(coins),
						releaseInputPledges: coins.releaseInputPledges.bind(coins),
						keepSponsorCoins: coins.keepSponsorCoins.bind(coins),
						renewFinalOpeningPledges: coins.renewFinalOpeningPledges.bind(coins)
					});
					if (this.options.reserves)
						Object.assign(fundingProvider, {
							releaseUnfinishedPledges:
								coins.releaseUnfinishedPledges?.bind(coins)
						});
					this.prepare?.(built);
					// The rule for the coins goes to the provider that was given.
					(
						built as unknown as { sponsorRuleGiven?: unknown }
					).sponsorRuleGiven = undefined;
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
			},
			release
		);
		this.started = node;
		if (!this.options.peerAway) peersHaveSpoken(node.node);
		this.fees.attach(node.backend);
		if (this.proof)
			Object.assign(node.backend, {
				getAssetSpliceInclusion: (
					txid: string,
					height: number
				): Promise<IAssetSpliceAnchor> => this.proof!(txid, height)
			});
		this.listen(node.backend);
		look?.();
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
			event.fee = this.feeOf(tx);
			this.events.push(event);
			try {
				const refused = this.refuse?.(tx) ?? this.below([tx]);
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
		if (this.options.packages)
			Object.assign(backend, {
				broadcastPackage: (raws: string[]): Promise<boolean> =>
					this.takePackage(raws.map((raw) => Transaction.fromHex(raw)))
			});
		if (this.options.byTxid) {
			const { confirmed, mempool } = this.chain;
			Object.assign(backend, {
				findTransactions: async (
					txids: string[]
				): Promise<(Buffer | null)[]> => {
					this.questions.push([...txids]);
					if (this.outage) throw new Error('no connection');
					return txids.map(
						(txid) => this.chain.transaction(txid)?.toBuffer() ?? null
					);
				},
				getTransactionHeight: async (
					txid: string,
					hints: IPlaceHints
				): Promise<number | null> => {
					this.places.push({ txid, ...hints });
					if (this.outage) throw new Error('no connection');
					return confirmed.get(txid)?.height ?? (mempool.has(txid) ? 0 : null);
				}
			});
		}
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

	/**
	 * The children sent for the commitment `parent`, alone or with it, each
	 * once: when, and the rate in sat/vB of the two together.
	 */
	children(
		events: readonly IExitEvent[],
		parent: Transaction
	): { height: number; rate: number; fee: number; tx: Transaction }[] {
		const name = `child of ${this.nameOf(parent)}`;
		const seen = new Set<string>();
		return events.flatMap(({ what, txid, tx, fee, height }) => {
			if (!tx || !what.endsWith(name) || seen.has(txid!)) return [];
			seen.add(txid!);
			const all = fee! + this.feeOf(parent, [this.funding])!;
			const rate = all / (tx.virtualSize() + parent.virtualSize());
			return [{ height, rate: twoDigits(rate), fee: fee!, tx }];
		});
	}

	/** What a transaction pays, in sats, where its inputs are on the chain or in `among`. */
	private feeOf(
		tx: Transaction,
		among: readonly Transaction[] = []
	): number | undefined {
		const values = tx.ins.map(({ hash, index }): number | undefined => {
			const from = Buffer.from(hash).reverse().toString('hex');
			return (
				among.find((each) => idOf(each) === from) ??
				this.chain.transaction(from)
			)?.outs[index].value;
		});
		return values.every((v): v is number => v !== undefined)
			? values.reduce((a, v): number => a + v, 0) -
					tx.outs.reduce((a, o): number => a + o.value, 0)
			: undefined;
	}

	/** Why the server's mempool does not take `txs` together, if so. */
	private below(txs: readonly Transaction[]): string | undefined {
		const fee = txs.reduce(
			(a, tx): number => a + (this.feeOf(tx, txs) ?? 0),
			0
		);
		const least =
			this.floor * txs.reduce((a, tx): number => a + tx.virtualSize(), 0);
		return fee < least
			? `min relay fee not met, ${fee} < ${Math.ceil(least)}`
			: undefined;
	}

	/** Two transactions at once: the server judges what they pay together. */
	private async takePackage(txs: readonly Transaction[]): Promise<boolean> {
		const last = txs[txs.length - 1];
		const event: IExitEvent = {
			height: this.chain.height,
			what: txs.map((tx): string => this.nameOf(tx)).join(' with '),
			txid: idOf(last),
			said: 'taken',
			tx: last,
			fee: this.feeOf(last, txs)
		};
		this.events.push(event);
		if (this.options.packages === 'unknown') {
			event.said = 'unknown method';
			return false;
		}
		if (this.silent) {
			event.said = 'no answer';
			// As the Electrum backend marks it.
			throw unansweredRead(new Error('close connect'));
		}
		try {
			const refused =
				txs.map((tx) => this.refusePackage?.(tx)).find(Boolean) ??
				this.below(txs);
			if (refused) throw new Error(refused);
			if (this.keepsPackages) for (const tx of txs) this.chain.admit(tx);
			return true;
		} catch (error) {
			event.said = 'refused: ' + (error as Error).message;
			throw error;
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

	/** Mine what waits in the server's mempool and pays enough for a block, with `tx`. */
	async mine(tx?: Transaction): Promise<void> {
		const { mempool } = this.chain;
		const taken = new Set<string>();
		if (tx) this.chain.admit(tx);
		for (const [txid, entry] of mempool) {
			const parents = entry.tx.ins
				.map(({ hash }) => Buffer.from(hash).reverse().toString('hex'))
				.filter((from) => mempool.has(from));
			const paid = [entry, ...parents.map((from) => mempool.get(from)!)];
			const fee = paid.reduce((sum, each) => sum + each.fee, 0);
			const size = paid.reduce((sum, { vsize }) => sum + vsize, 0);
			if (fee >= this.blockRate * size)
				for (const each of [txid, ...parents]) taken.add(each);
		}
		this.chain.mine(undefined, undefined, (txid) => taken.has(txid));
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

	/** The proof that the server's headers give, of what its blocks have. */
	proveBlocks(): void {
		this.proof = async (txid, height): Promise<IAssetSpliceAnchor> => {
			if (this.chain.confirmed.get(txid)?.height !== height)
				throw new Error('no such transaction in that block');
			return {
				txid,
				blockHash: height.toString(16).padStart(64, '0'),
				confirmations: this.chain.height - height + 1
			};
		};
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

	/**
	 * A reorganisation takes the last `n` blocks. What they held waits in the
	 * mempool again, with what waited there before, as far as their locks let
	 * them. With `gone` the server has nothing that was in these blocks.
	 */
	async reorganise(n: number, gone = false): Promise<void> {
		const { confirmed, mempool } = this.chain;
		const { outputs } = this.inside as unknown as {
			outputs: Map<string, { height: number }>;
		};
		this.chain.height -= n;
		const next = this.chain.height + 1;
		const taken = [...confirmed].filter(([, { height }]) => height >= next);
		const touched = new Set<string>();
		for (const [, { tx }] of taken) {
			for (const { hash, index } of tx.ins) {
				const from = Buffer.from(hash).reverse().toString('hex');
				const spent = this.chain.transaction(from)?.outs[index];
				if (spent) touched.add(electrumScriptHash(spent.script));
			}
			for (const { script } of tx.outs) touched.add(electrumScriptHash(script));
		}
		for (const [txid, { tx }] of taken)
			for (const index of tx.outs.keys())
				outputs.get(txid + ':' + index)!.height = 0;
		// A commitment's lock time is a time long past, not a height.
		const waits = (tx: Transaction): boolean =>
			(tx.locktime < next || tx.locktime >= 500_000_000) &&
			tx.ins.every(({ hash, index, sequence }) => {
				const from = Buffer.from(hash).reverse().toString('hex');
				const known = outputs.get(from + ':' + index);
				const lock = sequence >>> 31 ? 0 : sequence & 0xffff;
				return (
					!!known &&
					(!lock || (known.height > 0 && known.height + lock <= next))
				);
			});
		const waited = [...mempool];
		mempool.clear();
		for (const [txid, { tx }] of taken) {
			if (gone || !waits(tx)) {
				this.forget(txid);
				continue;
			}
			confirmed.delete(txid);
			const [fee, vsize] = [this.feeOf(tx) ?? 0, tx.virtualSize()];
			mempool.set(txid, { tx, fee, vsize });
		}
		for (const [txid, entry] of waited) {
			mempool.set(txid, entry);
			if (!waits(entry.tx)) this.forget(txid);
		}
		this.inside.announce(touched, true);
		await idle();
	}

	/** Drop all that waits, what spends another first. */
	forgetAll(): void {
		for (const txid of [...this.chain.mempool.keys()].reverse())
			this.forget(txid);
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

	/** The channel's row, as the application lists it. */
	get row(): IChannelInfo {
		return this.started!.node.listChannels().find(
			({ channelId }) => channelId.toString('hex') === this.id
		)!;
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
	const pair = plainTypePair(s, 0, options.generation);
	if (pair.stores[0].canUpdateFinalCommitments)
		plainRounds(pair.devices, pair.id, 1);
	const world = new ExitWorld(pair, options);
	s.closing((): void => world.stop());
	return world;
}
