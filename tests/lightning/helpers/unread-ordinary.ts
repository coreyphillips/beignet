/**
 * An ordinary channel between two channel managers on a test chain, the first
 * with a store and a chain watcher, and a server that can have no answer for
 * the history of a script while it still has every transaction by its txid.
 */
import crypto from 'crypto';
import * as bitcoin from 'bitcoinjs-lib';
import { Channel } from '../../../src/lightning/channel/channel';
import type { IChannelPersistResult } from '../../../src/lightning/channel/channel-actions';
import {
	ChannelManager,
	type IChannelManagerConfig
} from '../../../src/lightning/channel/channel-manager';
import { signRemoteCommitment } from '../../../src/lightning/channel/commitment-builder';
import { ordinaryFundingSpends } from '../../../src/lightning/channel/ordinary-funding-spends';
import { isTaprootChannel } from '../../../src/lightning/channel/types';
import {
	ChainWatcher,
	computeScriptHash,
	type IFundingSpends
} from '../../../src/lightning/chain/chain-watcher';
import { ChainMonitor } from '../../../src/lightning/chain/chain-monitor';
import type { IPlaceHints } from '../../../src/lightning/chain/transaction-places';
import { OutputStatus } from '../../../src/lightning/chain/types';
import { refusedHistory } from '../../../src/lightning/chain/unanswered-read';
import {
	derivePublicKey,
	deriveRevocationPubkey,
	perCommitmentPointFromSecret
} from '../../../src/lightning/keys/derivation';
import { MAX_INDEX } from '../../../src/lightning/keys/shachain';
import type { IFundingProvider } from '../../../src/lightning/node/types';
import { buildToLocalScript } from '../../../src/lightning/script/commitment';
import { buildTaprootSecondLevelOutput } from '../../../src/lightning/script/commitment-taproot';
import { createFundingScript } from '../../../src/lightning/script/funding';
import { createTaprootFundingScript } from '../../../src/lightning/script/funding-taproot';
import { SqliteStorage } from '../../../src/lightning/storage/sqlite-storage';
import { ecc } from '../../../src/utils/ecc';
import { TestChain, TestChainBackend } from './auxiliary-chain';
import { configOf, privAt, seedFor } from './taproot-revoked-fixture';
import { writableState } from './writable-state';

export type OrdinaryKind = 'static_remotekey' | 'anchors' | 'taproot';

const sha = (v: Buffer | string): Buffer =>
	crypto.createHash('sha256').update(v).digest();
export const settle = async (): Promise<void> => {
	for (let i = 0; i < 40; i++) await new Promise<void>((r) => setImmediate(r));
};
const display = (hash: Buffer): string =>
	Buffer.from(hash).reverse().toString('hex');
const DESTINATION = Buffer.concat([
	Buffer.from('0014', 'hex'),
	Buffer.alloc(20, 0x42)
]);
const CAPACITY = 3_000_000;
/** As bitcoind says it, behind any server. */
export const MISSING = 'bad-txns-inputs-missingorspent';

/** A server on the chain. It counts what it is asked for by txid. */
export class UnreadServer extends TestChainBackend {
	/** The scripts whose history it has no answer for, by script hash. */
	readonly silent = new Set<string>();
	/** The scripts whose history it gives as empty. */
	readonly empty = new Set<string>();
	/** The txids of each message, and what was read of scripts. */
	readonly asked: string[][] = [];
	readonly histories: string[] = [];
	/** Whether it tells the height of a transaction. */
	tellsHeight = true;
	/** What it was told of the block when it was asked for it. */
	readonly hints: (IPlaceHints | undefined)[] = [];
	/** What it gives for a txid in place of the transaction. */
	readonly gives = new Map<string, Buffer>();

	/** `like`: another one that this one is as. */
	constructor(chain: TestChain, like?: UnreadServer) {
		super(chain);
		for (const hash of like?.silent ?? []) this.silent.add(hash);
		for (const hash of like?.empty ?? []) this.empty.add(hash);
		this.tellsHeight = like?.tellsHeight ?? true;
	}

	override async getScriptHashHistory(
		hash: string
	): Promise<{ txid: string; height: number }[]> {
		this.histories.push(hash);
		if (this.silent.has(hash))
			throw refusedHistory(new Error('no answer'), { times: 0 });
		return this.empty.has(hash) ? [] : super.getScriptHashHistory(hash);
	}

	override async subscribeToScriptHash(
		hash: string,
		onChange: () => void
	): Promise<void> {
		if (this.silent.has(hash)) throw new Error('no answer');
		return super.subscribeToScriptHash(hash, onChange);
	}

	override async subscribeToHeaders(
		onNewBlock: (height: number, linked?: boolean) => void
	): Promise<void> {
		let last: number | undefined;
		return super.subscribeToHeaders((height) => {
			const linked = last === height - 1;
			last = height;
			onNewBlock(height, linked);
		});
	}

	async findTransactions(txids: readonly string[]): Promise<(Buffer | null)[]> {
		this.asked.push([...txids]);
		return txids.map(
			(txid) =>
				this.gives.get(txid) ?? this.chain.transaction(txid)?.toBuffer() ?? null
		);
	}

	async getTransactionHeight(
		txid: string,
		hints?: IPlaceHints
	): Promise<number | undefined> {
		this.hints.push(hints);
		return this.tellsHeight
			? this.chain.confirmed.get(txid)?.height ??
					(this.chain.mempool.has(txid) ? 0 : undefined)
			: undefined;
	}
}

const FEE_KEY = sha('fee key');

/** Coins of one key, which pay the fee of what has none of its own. */
function feeCoins(): bitcoin.Transaction {
	const pubkey = Buffer.from(ecc.pointFromScalar(FEE_KEY, true)!);
	const coins = new bitcoin.Transaction();
	coins.version = 2;
	coins.addInput(sha('fee coins'), 0);
	const script = bitcoin.payments.p2wpkh({ pubkey }).output!;
	for (let i = 0; i < 40; i++) coins.addOutput(script, 50_000);
	return coins;
}

function feeWallet(
	chain: TestChain,
	coins: bitcoin.Transaction
): IFundingProvider {
	const pubkey = Buffer.from(ecc.pointFromScalar(FEE_KEY, true)!);
	return {
		selectFeeBumpInputs: async () => {
			const index = [...Array(40).keys()].find(
				(i) => !chain.spender(coins.getId(), i)
			)!;
			return {
				inputs: [
					{
						prevTx: coins.toBuffer(),
						prevOutputIndex: index,
						value: 50_000n,
						sequence: 0xfffffffd,
						confirmed: true,
						signWitness: (
							tx: bitcoin.Transaction,
							i: number,
							value: bigint
						): Buffer[] => {
							const code = bitcoin.payments.p2pkh({ pubkey }).output!;
							const hash = tx.hashForWitnessV0(i, code, Number(value), 1);
							const signature = Buffer.from(ecc.sign(hash, FEE_KEY));
							return [bitcoin.script.signature.encode(signature, 1), pubkey];
						}
					}
				],
				changeScript: coins.outs[0].script
			};
		}
	} as unknown as IFundingProvider;
}

/** `confirmed`: whether a block has the funding, and the channel is in use. */
export async function ordinaryWorld(
	kind: OrdinaryKind,
	payments = 3,
	confirmed = true
): Promise<OrdinaryWorld> {
	const world = new OrdinaryWorld(kind);
	await world.open(payments, confirmed);
	return world;
}

type ChainInside = {
	spentBy: Map<string, string>;
	outputs: Map<string, { height: number }>;
	byScript: Map<string, Set<string>>;
	announce(scripts: Iterable<string>, block: boolean): void;
};

export class OrdinaryWorld {
	readonly chain = new TestChain();
	store = new SqliteStorage(':memory:');
	readonly funding = new bitcoin.Transaction();
	readonly coins = feeCoins();
	/** The peer's commitment in each of its states, the current one last. */
	readonly states: bitcoin.Transaction[] = [];
	/** What the watcher sent and the chain took, by height. */
	readonly sent: [number, string][] = [];
	/** What it sent and the server refused, by height. */
	readonly refused: [number, bitcoin.Transaction][] = [];
	/** Why the server refuses a transaction, beside what the chain says of it. */
	refuse?: (tx: bitcoin.Transaction) => string | undefined;
	readonly errors: string[] = [];
	readonly script: Buffer;
	id!: Buffer;
	server!: UnreadServer;
	watcher!: ChainWatcher;
	manager!: ChannelManager;
	private readonly peer: ChannelManager;
	private readonly configs: Record<'own' | 'peer', IChannelManagerConfig>;
	/** Called before each message of this side leaves. */
	beforeMessage: () => void = () => undefined;

	constructor(kind: OrdinaryKind) {
		this.chain.witnessScriptsOnTrust = kind !== 'taproot';
		this.store.open();
		this.chain.seed(this.coins);
		const config = (own: boolean): IChannelManagerConfig => {
			const seed = seedFor(own ? 5300 : 5301);
			return {
				...configOf(seed, kind === 'taproot' && own),
				...(kind === 'anchors' ? { preferAnchors: true } : {}),
				revocationBasepointSecret: privAt(seed, 1),
				paymentBasepointSecret: privAt(seed, 2),
				delayedPaymentBasepointSecret: privAt(seed, 3),
				...(own && {
					persistence: {
						persist: ({
							channelId,
							channel,
							peerPubkey,
							outbox
						}): IChannelPersistResult => {
							this.store.saveChannel(
								channelId.toString('hex'),
								channel.getFullState() as never,
								peerPubkey
							);
							return {
								committed: true,
								outboxIds: outbox?.outbound.map((_m, i) => i + 1) ?? []
							};
						}
					}
				})
			} as IChannelManagerConfig;
		};
		this.configs = { own: config(true), peer: config(false) };
		this.peer = new ChannelManager(this.configs.peer);
		const keys = [this.ownKey, this.peerKey] as const;
		this.script =
			kind === 'taproot'
				? createTaprootFundingScript(...keys).p2trOutput
				: createFundingScript(...keys).p2wshOutput;
		this.funding.version = 2;
		this.funding.addInput(sha(`coin ${kind}`), 0);
		this.funding.addOutput(this.script, CAPACITY);
	}

	private get ownKey(): Buffer {
		return this.configs.own.localBasepoints.fundingPubkey;
	}
	private get peerKey(): Buffer {
		return this.configs.peer.localBasepoints.fundingPubkey;
	}

	/** This side's manager and watcher, new or again. */
	private async run(): Promise<void> {
		const { configs, peer } = this;
		const manager = (this.manager = new ChannelManager(configs.own));
		manager.on('message:outbound', (_p: string, type: number, m: Buffer) => {
			this.beforeMessage();
			peer.handleMessage(this.ownKey.toString('hex'), type, m);
		});
		peer.removeAllListeners('message:outbound');
		peer.on('message:outbound', (_p: string, type: number, m: Buffer) =>
			manager.handleMessage(this.peerKey.toString('hex'), type, m)
		);
		manager.on('error', (_id: unknown, error: unknown) =>
			this.errors.push(String(error))
		);
		manager.on('monitor:updated', (id: string, monitor: ChainMonitor) =>
			this.store.saveChainMonitor(id, monitor.getFullState())
		);
		manager.setFundingProvider(feeWallet(this.chain, this.coins));

		const server = (this.server = new UnreadServer(this.chain, this.server));
		const send = server.broadcastTransaction.bind(server);
		server.broadcastTransaction = async (hex): Promise<string> => {
			const tx = bitcoin.Transaction.fromHex(hex);
			const known = this.chain.transaction(tx.getId());
			try {
				const why = this.refuse?.(tx);
				if (why) throw new Error(why);
				await send(hex);
			} catch (error) {
				this.refused.push([this.chain.height, tx]);
				throw /already spent|does not exist/.test(String(error))
					? new Error(MISSING)
					: error;
			}
			if (!known) this.sent.push([this.chain.height, tx.getId()]);
			return tx.getId();
		};
		const watcher = (this.watcher = new ChainWatcher({
			backend: server,
			channelManager: manager,
			destinationScript: DESTINATION,
			getSweepFeeRatePerVbyte: (): number => 10,
			// As the node has it.
			fundingSpends: (id, outpoints, final): IFundingSpends | undefined => {
				const channel = manager.getChannel(id);
				if (final || !channel) return undefined;
				return ordinaryFundingSpends(
					channel,
					outpoints,
					manager.getMonitor(id)?.getFullState().commitmentBroadcast,
					(funding) =>
						this.store.loadPeerCommitmentTxids(id.toString('hex'), funding)
				);
			}
		}));
		watcher.on('error', (error: Error) => this.errors.push(error.message));
		watcher.on('watch:output:requested', (txid: string, index: number) => {
			watcher
				.watchOutputByTxid(txid, index)
				.catch((error: Error) => this.errors.push(error.message));
		});
		await watcher.start();
	}

	async open(payments: number, confirmed: boolean): Promise<void> {
		await this.run();
		const { manager, peer, funding } = this;
		const channel = manager.openChannel(
			this.peerKey.toString('hex'),
			BigInt(CAPACITY),
			1_000_000_000n
		);
		const state = channel.getFullState();
		let signature = Buffer.alloc(64, 1);
		if (!isTaprootChannel(state.channelType)) {
			channel.setFundingOutpoint(funding.getHash(), 0);
			signature = signRemoteCommitment(
				state as never,
				channel.getSigner()!,
				state.remoteCurrentPerCommitmentPoint!
			).signature;
		}
		this.id = manager.createFunding(channel, funding.getHash(), 0, signature)!;
		await settle();
		if (!confirmed) return;
		this.chain.seed(funding);
		await settle();
		this.chain.advance(6);
		await settle();
		peer.handleFundingConfirmed(this.id);
		await settle();
		this.states.push(this.peerCommitment());
		for (let i = 0; i < payments; i++) this.pay(i, i < payments - 1);
	}

	/** A payment to the peer, which claims it or leaves it open. */
	pay(n: number, claims: boolean, sats = 40_000): void {
		this.add(this.manager, n, sats, 400);
		if (claims) this.claim(n);
	}

	/** One of the peer to this side, that ends in so many blocks. */
	receive(n: number, sats: number, blocks: number): void {
		this.add(this.peer, n, sats, blocks);
	}

	private add(
		by: ChannelManager,
		n: number,
		sats: number,
		blocks: number
	): void {
		this.next(
			by.addHtlc(
				this.id,
				BigInt(sats) * 1000n,
				sha(this.preimage(n, by === this.manager)),
				this.chain.height + blocks,
				Buffer.alloc(1366, 3)
			)
		);
	}

	/** The peer claims a payment of this side, or this side one of the peer. */
	claim(n: number, byPeer = true): void {
		const payee = byPeer ? this.peer : this.manager;
		this.next(payee.fulfillHtlc(this.id, BigInt(n), this.preimage(n, byPeer)));
	}

	private preimage(n: number, toPeer: boolean): Buffer {
		return sha((toPeer ? 'payment ' : 'received ') + n);
	}

	private next({ ok, error }: { ok: boolean; error?: string }): void {
		if (!ok) throw new Error(error);
		this.states.push(this.peerCommitment());
	}

	/**
	 * The peer's second stage for the output of `sats` of an old state: it pays
	 * a script whose revocation key this side has.
	 */
	taken(
		old: bitcoin.Transaction,
		sats: number,
		fee = 1_000
	): bitcoin.Transaction {
		const state = this.manager.getChannel(this.id)!.getFullState();
		const n = this.states.findIndex((s) => s.getId() === old.getId());
		const point = perCommitmentPointFromSecret(
			state.shaChainStore.getSecret(MAX_INDEX - BigInt(n))!
		);
		const keys = [
			deriveRevocationPubkey(state.localBasepoints.revocationBasepoint, point),
			derivePublicKey(state.remoteBasepoints!.delayedPaymentBasepoint, point),
			state.localConfig.toSelfDelay
		] as const;
		const second = new bitcoin.Transaction();
		second.version = 2;
		const output = old.outs.findIndex(({ value }) => value === sats);
		second.addInput(old.getHash(), output);
		second.addOutput(
			isTaprootChannel(state.channelType)
				? buildTaprootSecondLevelOutput(...keys).output
				: bitcoin.payments.p2wsh({
						redeem: { output: buildToLocalScript(...keys) }
				  }).output!,
			sats - fee
		);
		second.setWitness(0, [
			Buffer.alloc(64, 1),
			Buffer.alloc(32, 2),
			Buffer.of(3)
		]);
		return second;
	}

	/** What the peer would close with now. */
	peerCommitment(): bitcoin.Transaction {
		const channel = this.peer.getChannel(this.id)!;
		const plan = channel.prepareForceClose(channel.getSigner()!);
		if (!plan.ok) throw new Error(plan.error);
		return bitcoin.Transaction.fromBuffer(plan.commitmentTx);
	}

	get outpoint(): string {
		return this.funding.getId() + ':0';
	}

	/** The txids that the store has for the funding, the oldest first. */
	get listed(): string[] {
		const list = this.store.loadPeerCommitmentTxids(
			this.id.toString('hex'),
			this.outpoint
		);
		return (list.toString('hex').match(/.{64}/g) ?? []) as string[];
	}

	get scriptHash(): string {
		return computeScriptHash(this.script);
	}

	/** The server has an answer for every script again. */
	answer(): void {
		this.server.silent.clear();
	}

	/**
	 * The channel goes on on the output of `splice`, which spends the funding:
	 * the funding is watched for a spend by anything else.
	 */
	async leaveFor(splice: bitcoin.Transaction): Promise<void> {
		const { id, watcher, funding, script } = this;
		const [from, to] = [funding.getId(), splice.getId()];
		writableState(this.manager.getChannel(id)!).preSpliceSpendWatches = [
			{
				txid: from,
				outputIndex: 0,
				script: script.toString('hex'),
				spliceTxid: to
			}
		];
		await watcher.watchFundingSpendDuringSplice(id, from, 0, script, to);
		await watcher.watchFundingOutput(id, to, 0, 3, splice.outs[0].script);
		await settle();
	}

	/** The server has no answer for the history of these scripts from now on. */
	silence(...scripts: Buffer[]): void {
		for (const script of scripts)
			this.server.silent.add(computeScriptHash(script));
	}

	/** The scripts that all states have in common. */
	get shared(): Buffer[] {
		const [first, ...others] = this.states.map(({ outs }) =>
			outs.map(({ script }) => script)
		);
		return first.filter((script) =>
			others.every((scripts) => scripts.some((s) => s.equals(script)))
		);
	}

	/** Stop, and start over the same store. */
	async restart(): Promise<void> {
		this.watcher.stop();
		this.server.close();
		const id = this.id.toString('hex');
		const { state, peerPubkey } = this.store.loadChannel(id)!;
		await this.run();
		this.manager.restoreChannel(new Channel(state), peerPubkey);
		const own = this.configs.own;
		for (const { state: saved } of this.store.loadAllChainMonitors())
			this.manager.restoreMonitor(
				id,
				ChainMonitor.restore(
					saved,
					state,
					DESTINATION,
					10,
					own.revocationBasepointSecret!,
					own.paymentBasepointSecret!,
					undefined,
					own.delayedPaymentBasepointSecret,
					own.htlcBasepointSecret
				)
			);
		for (const output of this.manager
			.getMonitor(this.id)
			?.getTrackedOutputs() ?? []) {
			const { txid, outputIndex, status } = output;
			if (status === OutputStatus.IRREVOCABLY_RESOLVED) continue;
			const spent = status === OutputStatus.SPEND_CONFIRMED;
			await this.watcher.watchOutputByTxid(
				txid,
				outputIndex,
				spent ? output.resolutionTxid : undefined,
				spent ? output.confirmationHeight : undefined
			);
		}
		await this.watcher.watchFundingOutput(
			this.id,
			this.funding.getId(),
			0,
			3,
			this.script
		);
		await settle();
	}

	/** Start over a new store with the channel's row alone, as a restore writes it. */
	async restore(): Promise<void> {
		const id = this.id.toString('hex');
		const before = this.store;
		const { state, peerPubkey } = before.loadChannel(id)!;
		this.store = new SqliteStorage(':memory:');
		this.store.open();
		this.store.saveChannel(id, state, peerPubkey);
		await this.restart();
		before.close();
	}

	/** The next block, with `tx`. `trusted`: whatever its witness says. */
	async block(tx?: bitcoin.Transaction, trusted = false): Promise<void> {
		this.chain.mine(tx, trusted ? (): void => undefined : undefined);
		await settle();
	}

	/** The next block, with an old state and what the peer takes of it, and a minute after it. */
	async blockOf(
		old: bitcoin.Transaction,
		...taken: bitcoin.Transaction[]
	): Promise<void> {
		this.chain.admit(old);
		for (const tx of taken) this.chain.admit(tx, () => undefined);
		await this.block();
		await this.minute();
	}

	async blocks(count: number): Promise<void> {
		for (let i = 0; i < count; i++) await this.block();
	}

	/**
	 * A reorganisation takes the last block. What it held waits for another
	 * one, or with `gone` the server has it no more, nor what waited before.
	 */
	async reorganise(gone = false): Promise<void> {
		const { confirmed, mempool } = this.chain;
		const inside = this.chain as unknown as ChainInside;
		const taken = [...confirmed].filter(
			([, { height }]) => height === this.chain.height
		);
		this.chain.height--;
		for (const [txid, { tx }] of taken) {
			confirmed.delete(txid);
			mempool.set(txid, { tx, fee: 1_000, vsize: tx.virtualSize() });
			for (const index of tx.outs.keys())
				inside.outputs.get(txid + ':' + index)!.height = 0;
		}
		for (const [txid, { tx }] of gone ? [...mempool] : []) {
			mempool.delete(txid);
			for (const { hash, index } of tx.ins)
				inside.spentBy.delete(display(hash) + ':' + index);
			for (const index of tx.outs.keys())
				inside.outputs.delete(txid + ':' + index);
			for (const known of inside.byScript.values()) known.delete(txid);
		}
		inside.announce([], true);
		await settle();
	}

	async minute(): Promise<void> {
		this.watcher.recheckAllWatches();
		await settle();
	}

	/** The close that this side has on record. */
	get close():
		| { type: string; txid: string; height: number; spends?: string }
		| undefined {
		const close = this.manager.getMonitor(this.id)?.getFullState()
			.commitmentBroadcast;
		if (!close) return undefined;
		const { commitmentType, txid, blockHeight, spentOutpoint } = close;
		return {
			type: commitmentType,
			txid,
			height: blockHeight,
			...(spentOutpoint && {
				spends: spentOutpoint.txid + ':' + spentOutpoint.outputIndex
			})
		};
	}

	stop(): void {
		this.watcher.stop();
		this.server.close();
		this.store.close();
	}
}
