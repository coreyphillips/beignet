/**
 * #2187 Step 6b, contract section 12 with v1.1: 6a's chain world
 * (helpers/asset-payments-chain.ts) with a test fee wallet on each node's
 * chain (`chainWallet`), a wallet host that pays the claims it is asked
 * for, and the reads of the coin path's records and the chain ends.
 *
 * Each side's wallet is one `chainWallet` for the whole world (its frozen
 * coins are the wallet's own store, so they outlive a restart), reading
 * the chain of the side's current build. Coins are funded through the
 * book, so every chain and every replay holds them, confirmed.
 */
import { createHash } from 'crypto';
import { Transaction } from 'bitcoinjs-lib';
import type { LightningNode } from '../../../src/lightning/node/lightning-node';
import type { TestChain, TestChainBackend } from './auxiliary-chain';
import { chainWallet, type IChainWallet } from './auxiliary-fee-wallet';
import type { Scratch } from './channel-type-pairs';
import {
	carrierOf,
	chainOf,
	profileChainWorld,
	type IProfileChainWorld,
	type IProfileChainWorldOptions
} from './asset-payments-chain';
import { internals, payInvoice } from './asset-payments-node';
import { PAIR_HEIGHT } from './conversion-managers';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

/** Code that does not exist on the base, reached by name: it fails with this. */
export function notImplemented(name: string): never {
	throw new Error('not implemented: ' + name);
}

/** The fixed P2TR script the paying host gives output 0. */
export const HOST_OUTPUT = Buffer.concat([
	Buffer.of(0x51, 32),
	Buffer.alloc(32, 7)
]);

/** The texts of section 8, as literals. */
export const T1 = 'Asset HTLC claim waits for a wallet coin: ';
export const T3 = 'the wallet coin leaves change below the dust limit';
export const T4 = 'the node has no fee wallet';
export const T5 =
	"the wallet coin selected for the claim is no longer the wallet's";
export const UNAUTHORIZED =
	'Wallet returned an unauthorized asset HTLC transaction';
export const INVALID_TEMPLATE = 'Invalid Bitcoin asset HTLC payout template';
export const OUTCOME_TEXT = 'Asset HTLC outcome not taken by the host: ';

export interface IOutpoint {
	txid: string;
	index: number;
}
const outpointText = (o: IOutpoint): string => o.txid + ':' + o.index;
const inputOutpoint = (i: { hash: Buffer; index: number }): IOutpoint => ({
	txid: Buffer.from(i.hash).reverse().toString('hex'),
	index: i.index
});

/** 2.4's selection key of an HTLC outpoint, as a literal rule. */
export const selectionKey = (o: IOutpoint): string =>
	createHash('sha256')
		.update('asset-htlc-fee-input/' + outpointText(o))
		.digest('hex');

/** One context the paying host was given, as plain facts. */
export interface IHostContext {
	kind: string;
	outpoint: string;
	ins: number;
	outs: number;
	hex: string;
	/** The second-level template the host was given, as hex. */
	secondLevel?: string;
	feeInputs?: {
		hash: Buffer;
		index: number;
		sequence: number;
		script: Buffer;
		value: bigint;
	}[];
}

/** Side i's wallet host (section 12's `payingHost`). */
export interface IPayingHost {
	contexts: IHostContext[];
	/** Calls left that answer null. */
	nullFor: number;
	/** Answer null while it holds. */
	nullWhen?: (c: IHostContext) => boolean;
	throwOnce: boolean;
	/** `outputRecoveryReceipt` throws once (the engine's retain fails). */
	receiptThrowsOnce: boolean;
	mutate?: (tx: Transaction) => void;
	/** Called with each context, before the host answers. */
	onContext?: (ctx: Any) => void;
	/** The next call waits until the returned release is called. */
	hold(): () => void;
	/** The first payout of each outpoint, kept and given again. */
	kept: Map<string, Buffer>;
}

/** The host of side i pays every HTLC claim it is asked for, as H3 says. */
export function payingHost(host: Any): IPayingHost {
	let held: Promise<void> | undefined;
	const state: IPayingHost = {
		contexts: [],
		nullFor: 0,
		throwOnce: false,
		receiptThrowsOnce: false,
		kept: new Map(),
		hold(): () => void {
			let release: () => void = (): void => undefined;
			held = new Promise<void>((r): void => {
				release = r;
			});
			return (): void => release();
		}
	};
	host.assetSpliceRecoveryVersion = 1;
	host.outputRecoveryReceipt = (
		_id: string,
		_parent: string,
		_index: number,
		payout: Transaction
	): Buffer => {
		if (state.receiptThrowsOnce) {
			state.receiptThrowsOnce = false;
			throw new Error('test: receipt throws once');
		}
		return Buffer.from(payout.getId(), 'hex');
	};
	host.restoreOutputReceipt = async (): Promise<void> => undefined;
	host.recoverHtlc = async (ctx: Any): Promise<Transaction | null> => {
		const tx = ctx.transaction as Transaction;
		const outpoint = outpointText(inputOutpoint(tx.ins[0]));
		const c: IHostContext = {
			kind: ctx.kind,
			outpoint,
			ins: tx.ins.length,
			outs: tx.outs.length,
			hex: tx.toHex(),
			...(ctx.secondLevelTemplate && {
				secondLevel: (ctx.secondLevelTemplate as Transaction).toHex()
			}),
			...(ctx.feeInputs && {
				feeInputs: (ctx.feeInputs as IHostContext['feeInputs'])!.map((f) => ({
					...f
				}))
			})
		};
		state.contexts.push(c);
		state.onContext?.(ctx);
		const wait = held;
		held = undefined;
		if (wait) await wait;
		if (state.nullFor > 0) {
			state.nullFor--;
			return null;
		}
		if (state.nullWhen?.(c)) return null;
		if (state.throwOnce) {
			state.throwOnce = false;
			throw new Error('test: host throws once');
		}
		// The zero-fee second-level children are returned as given.
		if (String(ctx.kind).startsWith('htlc_second_level_')) return tx;
		const kept = state.kept.get(outpoint);
		if (kept) return Transaction.fromBuffer(kept);
		tx.outs[0].script = HOST_OUTPUT;
		tx.setWitness(0, ctx.signSweep(tx));
		state.mutate?.(tx);
		state.kept.set(outpoint, tx.toBuffer());
		return tx;
	};
	return state;
}

export interface ISponsorWorldOptions {
	generation: 5 | 6;
	/** Each side's coins, in sat, funded through the book. */
	coins?: { S?: number[]; R?: number[] };
	/** The side with no fee wallet given to its node. */
	noWallet?: 'S' | 'R';
	/** The side whose host has no onHtlcResolved. */
	noOutcomes?: 'S' | 'R';
	/** Called with each provider side i's node is given, before the node holds it (#2187 Step 6b2). */
	wrap?: (provider: Any, i: 0 | 1) => void;
	/** #2187 Step 7, opt-in: profileNodePair's, passed through (the restore). */
	afterTypePair?: IProfileChainWorldOptions['afterTypePair'];
	/** Opt-in: called with each build of side i's node, before it restores. */
	beforeRestore?: (node: LightningNode, i: 0 | 1) => void;
}

export interface ISponsorWorld extends IProfileChainWorld {
	wallet: [IChainWallet, IChainWallet];
	host: [IPayingHost, IPayingHost];
	/** Each side's watcher rate, sat/vB, when set; the node's own otherwise. */
	rate: [number | undefined, number | undefined];
	/** Each side's `selectFeeBumpInputs` calls, as their targets in sat. */
	selects: [bigint[], bigint[]];
	/** Each side's `pledgeTransactionInputs` calls, as raw hex. */
	pledges: [string[], string[]];
	/** Each side's next selections that throw "test: no selection". */
	failSelects: [number, number];
	/** A pledge of side i that this answers true for throws "test: no pledge", once. */
	failPledge: [
		((raw: string) => boolean) | undefined,
		((raw: string) => boolean) | undefined
	];
	/** Each side's host `onHtlcResolved` contexts, across builds. */
	outcomes: [Record<string, unknown>[], Record<string, unknown>[]];
	/** While true, side i's host `onHtlcResolved` throws "host down". */
	down: [boolean, boolean];
	/** Side i's node gets a fee wallet at its next build (or now, with `now`). */
	giveWallet(i: 0 | 1, now?: boolean): void;
	/** Side i's node loses its fee wallet now. */
	takeWallet(i: 0 | 1): void;
	/** A coin of side i's wallet, confirmed in the book at `height` (default the tip). */
	fund(i: 0 | 1, sat: number, height?: number): Transaction;
	/** Side i's `output-claim` records of the channel. */
	records(i: 0 | 1): { template: string; raw: string }[];
	/** Side i's selections: the records keyed by their own input 0's outpoint. */
	selections(i: 0 | 1): Transaction[];
	frozen(i: 0 | 1, o: IOutpoint): boolean;
	/** Side i's `asset-update-chain-end` records. */
	chainEnds(i: 0 | 1): Record<string, unknown>[];
	/** Side i's `asset-update-chain-told` records. */
	told(i: 0 | 1): Record<string, unknown>[];
	/** Side i's node:error lines starting with T1. */
	waits(i: 0 | 1): string[];
	/** Every transaction side i's node asked to publish, across builds. */
	published(i: 0 | 1): Transaction[];
	/** Side i's published spends of `o`. */
	spends(i: 0 | 1, o: IOutpoint): Transaction[];
	/**
	 * Side i's last published spend of `o` in the book: where a chain
	 * confirmed it already (a chain mines its own mempool at each block),
	 * at that height on every chain; else mined by the chains' own rules.
	 * Returns its height.
	 */
	mineSpend(i: 0 | 1, o: IOutpoint): Promise<number>;
	/** Take `txid` out of side i's mempool, as if its chain dropped it. */
	drop(i: 0 | 1, txid: string): void;
}

/** Section 12's `sponsorWorld`: call inside `withPaymentsSwitch`. */
export async function sponsorWorld(
	s: Scratch,
	o: ISponsorWorldOptions
): Promise<ISponsorWorld> {
	const current: [TestChain | undefined, TestChain | undefined] = [
		undefined,
		undefined
	];
	const backends: [TestChainBackend[], TestChainBackend[]] = [[], []];
	const view = (i: 0 | 1): TestChain =>
		({
			history: (sh: string): unknown => current[i]!.history(sh),
			transaction: (t: string): unknown => current[i]!.transaction(t),
			spender: (t: string, n: number): unknown => current[i]!.spender(t, n),
			seed: (tx: Transaction): unknown => current[i]!.seed(tx)
		}) as unknown as TestChain;
	const wallet: [IChainWallet, IChainWallet] = [
		chainWallet(view(0), 'fee 0'),
		chainWallet(view(1), 'fee 1')
	];
	const box: { S?: 0 | 1 } = {};
	const selects: ISponsorWorld['selects'] = [[], []];
	const pledges: ISponsorWorld['pledges'] = [[], []];
	const failSelects: [number, number] = [0, 0];
	const failPledge: ISponsorWorld['failPledge'] = [undefined, undefined];
	const outcomes: ISponsorWorld['outcomes'] = [[], []];
	const down: [boolean, boolean] = [false, false];
	const rate: ISponsorWorld['rate'] = [undefined, undefined];
	// Sides by index once built: the opener (S) is side 0 until then.
	const sideOf = (x: 'S' | 'R' | undefined): 0 | 1 | undefined =>
		x === undefined
			? undefined
			: x === 'S'
			? box.S ?? 0
			: ((1 - (box.S ?? 0)) as 0 | 1);
	const withWallet = (i: 0 | 1): boolean =>
		!taken.has(i) && (given.has(i) || sideOf(o.noWallet) !== i);
	const taken = new Set<0 | 1>();
	const given = new Set<0 | 1>();
	const nodes: [LightningNode | undefined, LightningNode | undefined] = [
		undefined,
		undefined
	];
	const provide = (node: LightningNode, i: 0 | 1): void => {
		if (!withWallet(i)) {
			(node as Any).fundingProvider = null;
			return;
		}
		const p = wallet[i].provider() as Any;
		const select = p.selectFeeBumpInputs.bind(p);
		p.selectFeeBumpInputs = async (
			target: bigint,
			...a: unknown[]
		): Promise<unknown> => {
			selects[i].push(target);
			if (failSelects[i] > 0) {
				failSelects[i]--;
				throw new Error('test: no selection');
			}
			return select(target, ...a);
		};
		const pledge = p.pledgeTransactionInputs.bind(p);
		p.pledgeTransactionInputs = async (raw: string): Promise<unknown> => {
			pledges[i].push(raw);
			if (failPledge[i]?.(raw)) {
				failPledge[i] = undefined;
				throw new Error('test: no pledge');
			}
			return pledge(raw);
		};
		o.wrap?.(p, i);
		(node as Any).fundingProvider = p;
	};
	const tell =
		(side: () => 0 | 1) =>
		(c: Record<string, unknown>): void => {
			const i = side();
			if (down[i]) throw new Error('host down');
			outcomes[i].push(c);
		};
	const hostOf = (i: 0 | 1): ((y: Record<string, unknown>) => void) =>
		tell(() => i);
	const c = await profileChainWorld(s, {
		generation: o.generation,
		afterTypePair: o.afterTypePair,
		// The opener (S) takes `auxiliary`, the acceptor (R) the receiver's.
		auxiliary: {
			onHtlcResolved: (x: Record<string, unknown>): void => {
				const S = box.S ?? 0;
				hostOf(S)(x);
			}
		},
		receiverAuxiliary: {
			onHtlcResolved: (x: Record<string, unknown>): void => {
				const R = (1 - (box.S ?? 0)) as 0 | 1;
				hostOf(R)(x);
			}
		},
		afterAttach: (node, i): void => {
			nodes[i] = node;
			current[i] = chainOf(node);
			const backend = (node as Any)._chainBackend as TestChainBackend;
			backends[i].push(backend);
			wallet[i].attach(backend);
			provide(node, i);
			const watcher = (node as Any).chainWatcher;
			if (watcher) {
				const own = watcher.getSweepFeeRatePerVbyte;
				watcher.getSweepFeeRatePerVbyte = (): number =>
					rate[i] ?? (own ? own() : 10);
			}
			o.beforeRestore?.(node, i);
		}
	});
	box.S = c.S;
	// The sides are known now: each node's wallet as its side's options say.
	for (const i of [0, 1] as const) if (nodes[i]) provide(nodes[i]!, i);
	const quiet = sideOf(o.noOutcomes);
	if (quiet !== undefined) {
		// A host with no onHtlcResolved at all: the manager reads it at each pass.
		const aux = (c.manager(quiet) as Any).config.auxiliaryChannels;
		aux.onHtlcResolved = undefined;
	}
	const host: [IPayingHost, IPayingHost] = [
		payingHost(c.w.p.dualFunding[0]),
		payingHost(c.w.p.dualFunding[1])
	];
	const id = c.w.p.id;
	const fund = (i: 0 | 1, sat: number, height?: number): Transaction => {
		const n = wallet[i].coins().length + selects[i].length + Math.random();
		const tx = new Transaction();
		tx.version = 2;
		tx.addInput(
			createHash('sha256').update(`sponsor coin ${i} ${n}`).digest(),
			0
		);
		tx.addOutput(wallet[i].script, sat);
		const at = height ?? c.book.tip;
		c.book.confirmed.push({ tx, height: at });
		for (const chain of c.book.chains.values())
			(c.book as Any).seedAt(chain, tx, at);
		return tx;
	};
	for (const sat of o.coins?.S ?? []) fund(c.S, sat, PAIR_HEIGHT - 5);
	for (const sat of o.coins?.R ?? []) fund(c.R, sat, PAIR_HEIGHT - 5);
	const published = (i: 0 | 1): Transaction[] =>
		backends[i].flatMap((b) => b.published.map((h) => Transaction.fromHex(h)));
	const spends = (i: 0 | 1, x: IOutpoint): Transaction[] =>
		published(i).filter((tx) =>
			tx.ins.some(
				(input) => outpointText(inputOutpoint(input)) === outpointText(x)
			)
		);
	const records = (i: 0 | 1): { template: string; raw: string }[] =>
		(c.store(i) as Any)
			.finalJournal()
			.read('output-claim', id)
			.records.map((r: Any) => ({ template: r.template, raw: r.raw }));
	const journal = (i: 0 | 1, kind: string): Record<string, unknown>[] =>
		c
			.store(i)
			.readAssetSpliceJournal<Record<string, unknown>>(id)
			.records.filter((r) => r.kind === kind);
	return {
		...c,
		wallet,
		host,
		rate,
		selects,
		pledges,
		failSelects,
		failPledge,
		outcomes,
		down,
		giveWallet(i, now): void {
			given.add(i);
			taken.delete(i);
			if (now && nodes[i]) provide(nodes[i]!, i);
		},
		takeWallet(i): void {
			taken.add(i);
			if (nodes[i]) (nodes[i] as Any).fundingProvider = null;
		},
		fund,
		records,
		selections: (i): Transaction[] =>
			records(i)
				.map((r) => ({ r, tx: Transaction.fromHex(r.raw) }))
				.filter(
					({ r, tx }) =>
						tx.ins.length > 1 &&
						r.template === selectionKey(inputOutpoint(tx.ins[0]))
				)
				.map(({ tx }) => tx),
		frozen: (i, x): boolean => wallet[i].wallet.isUtxoFrozen!(x.txid, x.index),
		chainEnds: (i) => journal(i, 'asset-update-chain-end'),
		told: (i) => journal(i, 'asset-update-chain-told'),
		waits: (i): string[] => c.w.nodeErrors[i].filter((m) => m.startsWith(T1)),
		published,
		spends,
		async mineSpend(i, x): Promise<number> {
			const all = spends(i, x);
			if (!all.length)
				throw new Error('sponsor: no spend of ' + outpointText(x));
			const tx = all[all.length - 1];
			const txid = tx.getId();
			const at = [...c.book.chains.values()]
				.map((chain) => chain.confirmed.get(txid)?.height)
				.find((h) => h !== undefined);
			if (at === undefined) return c.book.mine(tx);
			if (!c.book.confirmed.some((y) => y.tx.getId() === txid)) {
				c.book.confirmed.push({ tx, height: at });
				for (const chain of c.book.chains.values())
					if (!chain.confirmed.has(txid)) (c.book as Any).seedAt(chain, tx, at);
			}
			return at;
		},
		drop(i, txid): void {
			const chain = current[i] as Any;
			const entry = chain.mempool.get(txid);
			if (!entry) return;
			chain.mempool.delete(txid);
			for (const input of entry.tx.ins) {
				const point = outpointText(inputOutpoint(input));
				if (chain.spentBy.get(point) === txid) chain.spentBy.delete(point);
			}
		}
	};
}

/** Each side's host pays its balance outputs and takes every import. */
export function payBalances(c: ISponsorWorld): void {
	for (const i of [0, 1] as const)
		Object.assign(c.w.p.dualFunding[i], {
			recoverOutput: async (ctx: Any): Promise<Transaction> => {
				const parent = ctx.parent as Transaction;
				const tx = new Transaction();
				tx.version = 2;
				tx.addInput(parent.getHash(), ctx.outputIndex, ctx.delay);
				tx.addOutput(HOST_OUTPUT, parent.outs[ctx.outputIndex].value - 400);
				tx.setWitness(0, ctx.signSweep(tx, [parent]));
				return tx;
			},
			restoreOutputReceipt: async (): Promise<void> => undefined
		});
}

/** The outpoint of `parent`'s output `index`. */
export const outpointOf = (parent: Transaction, index: number): IOutpoint => ({
	txid: parent.getId(),
	index
});

/** An outcome as text: "<direction> <outcome> <htlcId> revealed=<flag>". */
export const outcomeText = (x: Record<string, unknown>): string =>
	`${String(x.direction)} ${String(x.outcome)} ${String(
		x.htlcId
	)} revealed=${String(x.preimageRevealed)}`;

/** A chain end record as text: "<offeredBy> <htlcId> <outcome> revealed=<flag>". */
export const chainEndText = (x: Record<string, unknown>): string =>
	`${String(x.offeredBy)} ${String(x.htlcId)} ${String(
		x.outcome
	)} revealed=${String(x.preimageRevealed)}`;

/** S pays R HTLC n (carrier `carrierOf(n)`): decided at delivery, or held. */
export async function pay(
	c: IProfileChainWorld,
	n: number,
	hold = false
): Promise<{ hash: Buffer; preimage: Buffer }> {
	const inv = c.w.receiver.node.createInvoice({
		amountMsat: 5000n,
		description: 'sponsor ' + n,
		...(hold && { hold: true })
	});
	payInvoice(c.w, inv, { wireAmountMsat: carrierOf(n) });
	await c.w.settle();
	return {
		hash: inv.paymentHash,
		preimage: internals(c.w.receiver.node).preimages.get(
			inv.paymentHash.toString('hex')
		)!
	};
}

/** What a transaction pays: its inputs' values less its outputs. */
export const feeOf = (tx: Transaction, values: number[]): number =>
	values.reduce((a, b) => a + b, 0) - tx.outs.reduce((a, o) => a + o.value, 0);

/** HTLC n's offered expiry at S. */
export const expiryOf = (c: IProfileChainWorld, n: number): number =>
	c.w.sender.manager
		.assetPaymentsOffered(c.w.p.channelId)!
		.htlcs.find((h) => h.id === BigInt(n))!.cltvExpiry;
