/**
 * #2187 Step 6a: helpers for the chain's arms for asset HTLCs of the
 * private splice profile (contract section 13 with v1.1).
 *
 * The chain world is probe 6-3's: each node's own TestChainBackend instance
 * takes a `listUnspent` (the overlay's tests keep a backend without one),
 * and every node built is given the world's chain in its `beforeRestore`
 * (v1.1 MUST-4), before its restore and start, so its first header is the
 * world's tip: the height, then each transaction the world confirmed, in
 * order, with the outputs it spent. Each opening's funding is confirmed ten
 * blocks below the pair's height, as the pair's managers are told.
 *
 * Every member of the step is reached through a narrow cast that fails at
 * run time with "not implemented: <name>". Texts are literals in the tests.
 */
import { Transaction } from 'bitcoinjs-lib';
import type { ChannelManager } from '../../../src/lightning/channel/channel-manager';
import type { LightningNode } from '../../../src/lightning/node/lightning-node';
import type { SqliteStorage } from '../../../src/lightning/storage/sqlite-storage';
import type { IFinalOutputClaim } from '../../../src/lightning/chain/final-output-claims';
import type { AssetUpdateChange } from '../../../src/lightning/channel/asset-splice-update-provider';
import type { Scratch } from './channel-type-pairs';
import { PAIR_HEIGHT } from './conversion-managers';
import {
	TestChain,
	electrumScriptHash,
	type TestChainBackend
} from './auxiliary-chain';
import {
	profileNodePair,
	type IComeBackOptions,
	type ILogged,
	type IProfileNodePair,
	type IProfileNodePairOptions
} from './asset-payments-node';
import { requestExit } from './asset-payments-outbox';

/** Fail cleanly where the build lacks a member of the step. */
function missing(name: string): never {
	throw new Error('not implemented: ' + name);
}

type Any = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

// ---------------------------------------------------------------------------
// The step's new members, reached by name
// ---------------------------------------------------------------------------

/** The claims' `ASSET_HTLC_FAIL_BACK_DEPTH` (section 4.1). */
export function claimsFailBackDepth(): number {
	// eslint-disable-next-line @typescript-eslint/no-require-imports
	const mod =
		require('../../../src/lightning/chain/final-output-claims') as Any;
	const depth = mod.ASSET_HTLC_FAIL_BACK_DEPTH as number | undefined;
	return depth ?? missing('ASSET_HTLC_FAIL_BACK_DEPTH');
}

/** The node's `ASSET_FORWARD_FAIL_BACK_DEPTH`. */
export function forwardFailBackDepth(): number {
	// eslint-disable-next-line @typescript-eslint/no-require-imports
	const mod = require('../../../src/lightning/node/lightning-node') as Any;
	return (
		(mod.ASSET_FORWARD_FAIL_BACK_DEPTH as number | undefined) ??
		missing('ASSET_FORWARD_FAIL_BACK_DEPTH')
	);
}

/** A claim's `failBackDepth` (section 4.1), undefined when unmarked. */
export const failBackDepthOf = (c: IFinalOutputClaim): number | undefined =>
	(c as unknown as { failBackDepth?: number }).failBackDepth;

/**
 * Replace the node's private `decidedProfilePreimage` (section 3) for a
 * fault case; the original is given to `f`. Returns the restore.
 */
export function stubDecided(
	node: LightningNode,
	f: (
		original: (id: string, htlcId: bigint, hash: Buffer) => Buffer | undefined
	) => (id: string, htlcId: bigint, hash: Buffer) => Buffer | undefined
): () => void {
	const own = node as unknown as Any;
	const original = own.decidedProfilePreimage as
		| ((id: string, htlcId: bigint, hash: Buffer) => Buffer | undefined)
		| undefined;
	if (typeof original !== 'function') missing('decidedProfilePreimage');
	own.decidedProfilePreimage = f(original.bind(node));
	return (): void => {
		delete own.decidedProfilePreimage;
	};
}

// ---------------------------------------------------------------------------
// The chain
// ---------------------------------------------------------------------------

/** A node's own test chain. */
export const chainOf = (node: LightningNode): TestChain =>
	(node as unknown as { _chainBackend: TestChainBackend })._chainBackend.chain;

/**
 * Probe 6-3's `listUnspent`, on the node's backend instance only: the
 * chain's unspent outputs of a script hash.
 */
export function onChain(node: LightningNode): void {
	const backend = (node as unknown as { _chainBackend: Any })._chainBackend;
	backend.listUnspent = async (sh: string): Promise<unknown[]> => {
		const c = backend.chain as Any;
		return [...(c.outputs as Map<string, Any>).entries()]
			.filter(
				([k, o]) => electrumScriptHash(o.script) === sh && !c.spentBy.has(k)
			)
			.map(([k, o]) => ({
				txid: k.split(':')[0],
				outputIndex: Number(k.split(':')[1]),
				valueSat: o.value,
				height: c.confirmed.get(k.split(':')[0])?.height ?? 0
			}));
	};
}

const outpointOf = (input: { hash: Buffer; index: number }): string =>
	Buffer.from(input.hash).reverse().toString('hex') + ':' + input.index;

/** A judge that takes any spend: a stand-in's witness is not run. */
export const PERMISSIVE = (): void => undefined;

/**
 * The world's chain, replayed on each node built (v1.1 MUST-4). `jump`
 * moves the world's own height (the pair's), after the chains.
 */
export class ChainBook {
	/** Every transaction the world confirmed, with its height, in order. */
	readonly confirmed: { tx: Transaction; height: number }[] = [];
	/** The live chains, by a key per node. */
	readonly chains = new Map<string, TestChain>();
	constructor(
		public tip: number,
		private readonly jump: (height: number) => Promise<void>
	) {}

	/**
	 * In a node's `beforeRestore`: its backend takes `listUnspent`, its
	 * openings' fundings join the book, and its new chain is given the book.
	 */
	attach(node: LightningNode, key: string): void {
		onChain(node);
		const storage = (node as unknown as { storage: SqliteStorage }).storage;
		for (const o of storage.loadFinalDaemonOpenings()) {
			const id = o.candidate.channelId;
			const hex = storage.loadFinalOpening(id)?.fundingTxHex;
			if (!hex) continue;
			const funding = Transaction.fromHex(hex);
			if (this.confirmed.some((c) => c.tx.getId() === funding.getId()))
				continue;
			this.confirmed.unshift({ tx: funding, height: PAIR_HEIGHT - 10 });
			for (const chain of this.chains.values())
				this.seedAt(chain, funding, PAIR_HEIGHT - 10);
		}
		const chain = chainOf(node);
		for (const c of this.confirmed) this.seedAt(chain, c.tx, c.height);
		chain.height = this.tip;
		this.chains.set(key, chain);
	}

	private seedAt(chain: TestChain, tx: Transaction, height: number): void {
		const was = chain.height;
		chain.height = height;
		chain.seed(tx);
		const spent = (chain as unknown as { spentBy: Map<string, string> })
			.spentBy;
		for (const input of tx.ins) spent.set(outpointOf(input), tx.getId());
		chain.height = Math.max(was, height);
	}

	/** `tx` in a block on every chain, then the world's height. Returns the block's height. */
	async mine(tx: Transaction, judge?: typeof PERMISSIVE): Promise<number> {
		const height = this.tip + 1;
		for (const chain of this.chains.values()) {
			chain.height = this.tip;
			chain.mine(tx, judge);
		}
		this.tip = height;
		this.confirmed.push({ tx, height });
		await this.jump(height);
		return height;
	}

	/** `tx` in every chain's mempool (height 0), no block. */
	admit(tx: Transaction, judge?: typeof PERMISSIVE): void {
		for (const chain of this.chains.values()) chain.admit(tx, judge);
	}

	/** Empty blocks on every chain up to `height`, then the world's height. */
	async advanceTo(height: number): Promise<void> {
		if (height <= this.tip) throw new Error('chain: the tip never goes back');
		for (const chain of this.chains.values()) {
			chain.height = this.tip;
			chain.advance(height - this.tip);
		}
		this.tip = height;
		await this.jump(height);
	}
}

/**
 * A one-input spend of `parent`'s output, its witness 64 zero bytes, the
 * preimage if given, a stub script and a stub control block, mined with a
 * judge that takes it: a claim of the output by whoever holds its path.
 */
export function standIn(
	parent: Transaction,
	outputIndex: number,
	o: { preimage?: Buffer } = {}
): Transaction {
	const tx = new Transaction();
	tx.version = 2;
	tx.addInput(parent.getHash(), outputIndex, 0xffffffff);
	tx.addOutput(Buffer.from('6a0473746e64', 'hex'), 0);
	tx.setWitness(0, [
		Buffer.alloc(64),
		...(o.preimage ? [o.preimage] : []),
		Buffer.from([0x51]),
		Buffer.alloc(33, 0xc0)
	]);
	return tx;
}

/** The output of `parent` worth `sat`: carriers are told apart by value. */
export function outputOfValue(parent: Transaction, sat: number): number {
	const i = parent.outs.findIndex((o) => o.value === sat);
	if (i < 0) throw new Error(`chain: no output of ${sat} sat`);
	return i;
}

/** HTLC n's carrier: 1,000,000 msat plus n times 100,000, so each output has its own value. */
export const carrierOf = (n: number): bigint =>
	1_000_000n + BigInt(n) * 100_000n;
/** HTLC n's carrier in sat. */
export const carrierSat = (n: number): number => Number(carrierOf(n) / 1000n);

// ---------------------------------------------------------------------------
// The pair on the chain
// ---------------------------------------------------------------------------

export interface IProfileChainWorldOptions {
	generation: 5 | 6;
	auxiliary?: Record<string, unknown>;
	receiverAuxiliary?: Record<string, unknown>;
	/** #2187 Step 6b, opt-in: each build of side i, once the book is attached. */
	afterAttach?: (node: LightningNode, i: 0 | 1) => void;
	/** #2187 Step 7, opt-in: profileNodePair's, passed through (the restore). */
	afterTypePair?: IProfileNodePairOptions['afterTypePair'];
}
export interface IProfileChainWorld {
	w: IProfileNodePair;
	book: ChainBook;
	/** The opener's (sender's) side and the acceptor's. */
	S: 0 | 1;
	R: 0 | 1;
	node(i: 0 | 1): LightningNode;
	manager(i: 0 | 1): ChannelManager;
	store(i: 0 | 1): SqliteStorage;
	/** `requestExit` on side i's store: its latest secured local commitment. */
	exit(i: 0 | 1): Transaction;
	exitOf(i: 0 | 1): Buffer | undefined;
	mine(tx: Transaction, judge?: typeof PERMISSIVE): Promise<number>;
	advanceTo(height: number): Promise<void>;
	/** A stand-in spend of `parent`'s output, mined; returns its height. */
	standIn(
		parent: Transaction,
		outputIndex: number,
		o?: { preimage?: Buffer }
	): Promise<number>;
	/** Side i's fulfils refused by the other side's host (probe 6-1). Returns the lift. */
	refuseFulfils(i: 0 | 1): () => void;
	/** Side i's watcher builder on `parent` at `rate`, with its trimmed and absent reports. */
	claimsOf(
		i: 0 | 1,
		parent: Transaction,
		rate: number,
		absent?: (hash: Buffer, htlcId: bigint, preimage?: Buffer) => void
	): IFinalOutputClaim[];
	/** Side i's store's htlc-timeout key, no write. */
	timedOut(i: 0 | 1, hash: Buffer, htlcId: bigint): boolean;
	/** Side i's logs of `action`. */
	logsOf(i: 0 | 1, action: string): ILogged[];
	restart(i: 0 | 1, o?: IComeBackOptions): Promise<void>;
	crash(i: 0 | 1, o?: IComeBackOptions): Promise<void>;
	close(): void;
}

/** A destination for the builder's claims. */
export const DESTINATION = Buffer.from('0014' + 'ae'.repeat(20), 'hex');

/** The other side's host refuses every round with a fulfil of side `i`. */
export function refuseFulfilsOf(w: IProfileNodePair, i: 0 | 1): () => void {
	const host = w.p.dualFunding[1 - i] as unknown as Any;
	const was = host.checkAssetUpdate;
	host.checkAssetUpdate = (round: {
		changes: readonly AssetUpdateChange[];
	}): void => {
		if (round.changes.some((c) => c.kind === 'fulfill'))
			throw new Error('test: no fulfil');
		return was?.(round);
	};
	return (): void => {
		host.checkAssetUpdate = was;
	};
}

/** Side i's watcher builder, as probe 6-1 calls it. */
export function claimsOfNode(
	node: LightningNode,
	channelId: Buffer,
	parent: Transaction,
	rate: number,
	absent?: (hash: Buffer, htlcId: bigint, preimage?: Buffer) => void
): IFinalOutputClaim[] {
	const watcher = (node as unknown as { chainWatcher: Any }).chainWatcher;
	// #2187 Step 6c4 (section 11): the anchor claim is read through
	// helpers/asset-payments-anchor.ts, so the lists here stand.
	return (
		watcher.finalOutputClaims(
			channelId,
			parent,
			DESTINATION,
			rate,
			undefined,
			absent
		) as IFinalOutputClaim[]
	).filter((c) => !('anchor' in c));
}

/**
 * 4b's `profileNodePair` on the chain (section 13 with v1.1 MUST-4): each
 * build of either node is given the book in its `beforeRestore`. Call
 * inside `withPaymentsSwitch`, or with it off for a guard.
 */
export async function profileChainWorld(
	s: Scratch,
	o: IProfileChainWorldOptions & Pick<IProfileNodePairOptions, 'onBuild'>
): Promise<IProfileChainWorld> {
	// The pair, once built: the book moves its height.
	const built: { pair?: IProfileNodePair } = {};
	const book = new ChainBook(PAIR_HEIGHT, async (h): Promise<void> => {
		await built.pair!.jump(h);
	});
	const pair = await profileNodePair(s, {
		generation: o.generation,
		auxiliary: o.auxiliary,
		receiverAuxiliary: o.receiverAuxiliary,
		onBuild: o.onBuild,
		afterTypePair: o.afterTypePair,
		beforeRestore: (node: LightningNode, i: 0 | 1): void => {
			book.attach(node, String(i));
			o.afterAttach?.(node, i);
		}
	});
	built.pair = pair;
	const w = pair;
	const S = w.sender.side;
	const R = w.receiver.side;
	const side = (i: 0 | 1): IProfileNodePair['sender'] =>
		i === S ? w.sender : w.receiver;
	const world: IProfileChainWorld = {
		w,
		book,
		S,
		R,
		node: (i) => side(i).node,
		manager: (i) => side(i).manager,
		store: (i) => w.p.stores[i],
		exit(i): Transaction {
			requestExit(w.p.stores[i], w.p.id);
			return Transaction.fromBuffer(world.exitOf(i)!);
		},
		exitOf: (i) =>
			w.p.stores[i].loadFinalDaemonOpening(w.p.id)?.exitToBroadcast,
		mine: (tx, judge) => book.mine(tx, judge),
		advanceTo: (h) => book.advanceTo(h),
		standIn: (parent, outputIndex, x = {}) =>
			book.mine(standIn(parent, outputIndex, x), PERMISSIVE),
		refuseFulfils: (i) => refuseFulfilsOf(w, i),
		claimsOf: (i, parent, rate, absent) =>
			claimsOfNode(side(i).node, w.p.channelId, parent, rate, absent),
		timedOut: (i, hash, htlcId) =>
			w.p.stores[i].finalHtlcTimedOut(w.p.id, hash, htlcId),
		logsOf: (i, action) => w.logs[i].filter((l) => l.action === action),
		restart: (i, x) => w.restart(i, x),
		crash: (i, x) => w.crash(i, x),
		close: () => w.close()
	};
	return world;
}

/** A manager's 'broadcast:tx' emits from now on. */
export function broadcastsOf(m: ChannelManager): Buffer[] {
	const into: Buffer[] = [];
	m.on('broadcast:tx', (tx: Buffer) => into.push(tx));
	return into;
}

/**
 * A forward world (5a's `profileForwardWorld`, 5b2's `acrossWorld`) on the
 * chain: `make` is given the `beforeRestore` that hands each build of B or
 * C the book; the book moves the world's own height by its `jump`, or by
 * its pair's.
 */
export async function onChainWorld<
	T extends { pair: IProfileNodePair; jump?: (h: number) => Promise<void> }
>(
	make: (
		beforeRestore: NonNullable<IProfileNodePairOptions['beforeRestore']>
	) => Promise<T>
): Promise<{ w: T; book: ChainBook }> {
	const built: { world?: T } = {};
	const book = new ChainBook(PAIR_HEIGHT, async (h): Promise<void> => {
		const world = built.world!;
		if (world.jump) await world.jump(h);
		else await world.pair.jump(h);
	});
	const world = await make((node: LightningNode, i: 0 | 1): void =>
		book.attach(node, String(i))
	);
	built.world = world;
	return { w: world, book };
}

/** `requestExit` on a store's channel: its latest secured local commitment. */
export function exitTx(store: SqliteStorage, id: string): Transaction {
	if (!store.loadFinalDaemonOpening(id)?.exitToBroadcast)
		requestExit(store, id);
	return Transaction.fromBuffer(
		store.loadFinalDaemonOpening(id)!.exitToBroadcast!
	);
}
