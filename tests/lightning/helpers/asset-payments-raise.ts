/**
 * #2187 Step 6b2, contract section 9 with v1.1: 6b's sponsor world
 * (helpers/asset-payments-sponsor.ts) with each provider's restores and
 * releases recorded, blocks that leave every mempool as it is, and the
 * reads of a raise's records. Code that does not exist on the base is
 * reached by name and fails with "not implemented: <name>".
 */
import { createHash } from 'crypto';
import { Transaction } from 'bitcoinjs-lib';
import * as claims from '../../../src/lightning/chain/asset-htlc-claims';
import type { Scratch } from './channel-type-pairs';
import { carrierSat, chainOf, outputOfValue } from './asset-payments-chain';
import {
	expiryOf,
	notImplemented,
	outpointOf,
	pay,
	sponsorWorld,
	type IOutpoint,
	type ISponsorWorld,
	type ISponsorWorldOptions
} from './asset-payments-sponsor';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

export { T3, T4 } from './asset-payments-sponsor';
/** Section 4's texts, as literals. */
export const T6 = 'Asset HTLC claim raise waits: ';
export const T7 = 'the claim and its child pay their cap';
export const T8 = "the claim's change is not in the wallet yet";
export const T9 = "the claim's coins are not on record";
/** The base's refusal of a restore. */
export const NOT_OWNED = 'Replacement fee input is not an owned pledge';
/** Every input of a child (2.4). */
export const RBF = 0xfffffffd;

/** 2.6's key of a claim's child n, as a literal rule. */
export const childKey = (txid: string, n: number): string =>
	createHash('sha256')
		.update('asset-htlc-fee-child/' + txid + '/' + n)
		.digest('hex');

/** `assetHtlcRaiseDue`'s facts (2.2 with v1.1 SHOULD-1). */
export interface IRaiseDue {
	kind: string;
	since: number;
	tip: number;
	due: number;
	sourceHeight: number;
	cltvExpiry: number;
	toSelfDelay: number;
	forwarded?: boolean;
}
/** `assetHtlcRaiseTarget`'s facts (2.3). */
export interface IRaiseTarget {
	first: number;
	current: number;
	rate: number;
}
/** `assetHtlcChildFee`'s facts (2.4). */
export interface IChildFee {
	target: number;
	claimFee: number;
	claimVsize: number;
	vsize: number;
	children: { fee: number; vsize: number }[];
}
interface IRules {
	assetHtlcRaiseDue: (o: IRaiseDue) => boolean;
	assetHtlcRaiseTarget: (o: IRaiseTarget) => number | null;
	assetHtlcChildFee: (o: IChildFee) => number;
}
const rules = claims as unknown as Partial<IRules>;
export const raiseDue = (o: IRaiseDue): boolean =>
	(rules.assetHtlcRaiseDue ?? notImplemented('assetHtlcRaiseDue'))(o);
export const raiseTarget = (o: IRaiseTarget): number | null =>
	(rules.assetHtlcRaiseTarget ?? notImplemented('assetHtlcRaiseTarget'))(o);
export const childFee = (o: IChildFee): number =>
	(rules.assetHtlcChildFee ?? notImplemented('assetHtlcChildFee'))(o);

/** One `restoreFeeBumpInputs` call: its outpoints, its `spentBy`, and whether it restored. */
export interface IRestore {
	inputs: string[];
	options: boolean;
	spentBy?: string[];
	ok: boolean;
}

export interface IRaiseWorld extends ISponsorWorld {
	/** Each side's restores, across builds. */
	restores: [IRestore[], IRestore[]];
	/** Each side's `releaseInputPledges` calls, as outpoints, across builds. */
	releases: [string[][], string[][]];
}

const idOf = (hash: Buffer): string =>
	Buffer.from(hash).reverse().toString('hex');
/** An input's outpoint, as text. */
export const pointOf = (i: { hash: Buffer; index: number }): string =>
	idOf(i.hash) + ':' + i.index;

/** 6b's `sponsorWorld`, its providers' restores and releases recorded. */
export async function raiseWorld(
	s: Scratch,
	o: ISponsorWorldOptions
): Promise<IRaiseWorld> {
	const restores: IRaiseWorld['restores'] = [[], []];
	const releases: IRaiseWorld['releases'] = [[], []];
	const c = await sponsorWorld(s, {
		...o,
		wrap: (p: Any, i): void => {
			const restore = p.restoreFeeBumpInputs.bind(p);
			p.restoreFeeBumpInputs = async (
				inputs: { prevTx: Buffer; prevOutputIndex: number }[],
				opts?: { spentBy?: readonly string[] }
			): Promise<unknown> => {
				const entry: IRestore = {
					inputs: inputs.map(
						(x) =>
							Transaction.fromBuffer(x.prevTx).getId() + ':' + x.prevOutputIndex
					),
					options: opts !== undefined,
					...(opts?.spentBy && { spentBy: [...opts.spentBy] }),
					ok: false
				};
				restores[i].push(entry);
				const got = await restore(inputs, opts);
				entry.ok = true;
				return got;
			};
			const release = p.releaseInputPledges?.bind(p);
			if (release)
				p.releaseInputPledges = async (
					outpoints: { txid: string; vout: number }[]
				): Promise<unknown> => {
					releases[i].push(outpoints.map((x) => x.txid + ':' + x.vout));
					return release(outpoints);
				};
			// #2187 Step 6c1: a caller's own wrap after these, opt-in.
			o.wrap?.(p, i);
		}
	});
	return Object.assign(c, { restores, releases });
}

/**
 * Blocks to `to` that leave every chain's mempool as it is (probe 6b2-3,
 * as asset-payments-chain-ends.test.ts E5 announces them); with `skip`,
 * only `to` is announced.
 */
export async function stall(
	c: ISponsorWorld,
	to: number,
	o: { skip?: boolean } = {}
): Promise<void> {
	if (to <= c.book.tip) throw new Error('stall: the tip never goes back');
	for (let x = o.skip ? to : c.book.tip + 1; x <= to; x++) {
		for (const chain of c.book.chains.values()) {
			chain.height = x;
			(
				chain as unknown as { announce(h: string[], block: boolean): void }
			).announce([], true);
		}
		c.book.tip = x;
		await c.w.jump(x);
	}
}

/** Side i's recorded children of `claim` (2.6), in n order. */
export function children(
	c: ISponsorWorld,
	i: 0 | 1,
	claim: Transaction
): Transaction[] {
	const records = c.records(i);
	const found: Transaction[] = [];
	for (let n = 0; ; n++) {
		const r = records.find((x) => x.template === childKey(claim.getId(), n));
		if (!r) return found;
		found.push(Transaction.fromHex(r.raw));
	}
}

/** What `tx` pays, its prevouts read from side i's chain, published or the book. */
export function paid(c: ISponsorWorld, i: 0 | 1, tx: Transaction): number {
	const chain = chainOf(c.node(i));
	const known = (txid: string): Transaction | undefined =>
		chain.transaction(txid) ??
		c.published(i).find((t) => t.getId() === txid) ??
		c.book.confirmed.find((x) => x.tx.getId() === txid)?.tx;
	let sum = 0;
	for (const input of tx.ins) {
		const prev = known(idOf(input.hash));
		if (!prev) throw new Error('paid: no ' + idOf(input.hash));
		sum += prev.outs[input.index].value;
	}
	return sum - tx.outs.reduce((a, x) => a + x.value, 0);
}

/** The claim's fee (carrier plus coins less outputs) on side i. */
export const claimFee = (
	c: ISponsorWorld,
	i: 0 | 1,
	claim: Transaction
): number => paid(c, i, claim);

/** The package rate of `claim` and `child`, sat/vB. */
export const pkg = (
	claim: Transaction,
	fee: number,
	child?: Transaction,
	fee2 = 0
): number =>
	(fee + fee2) / (claim.virtualSize() + (child ? child.virtualSize() : 0));

/** A child's vsize as 2.4 measures it: n inputs with a 72-byte signature and a 33-byte key, one P2WPKH output. */
export function measured(n: number): number {
	const t = new Transaction();
	t.version = 2;
	for (let k = 0; k < n; k++) t.addInput(Buffer.alloc(32, k + 1), 0, RBF);
	t.addOutput(Buffer.concat([Buffer.of(0, 20), Buffer.alloc(20)]), 1_000);
	for (let k = 0; k < n; k++)
		t.setWitness(k, [Buffer.alloc(72), Buffer.alloc(33)]);
	return t.virtualSize();
}

/** Side i's node:error lines starting with T6 + `reason`. */
export const raiseLines = (c: ISponsorWorld, i: 0 | 1, reason = ''): string[] =>
	c.w.nodeErrors[i].filter((m) => m.startsWith(T6 + reason));

/** Whether side i's chain holds `tx` in its mempool. */
export const pooled = (c: ISponsorWorld, i: 0 | 1, tx: Transaction): boolean =>
	chainOf(c.node(i)).mempool.has(tx.getId());

/** Side i's backend refusals across builds of the node it has now. */
export const refusedOf = (c: ISponsorWorld, i: 0 | 1): string[] =>
	(
		(c.node(i) as Any)._chainBackend.refused as {
			txid: string;
			reason: string;
		}[]
	).map((r) => r.txid);

/**
 * S pays R HTLC 0 (a 1,000 sat carrier), R decides it and S's host refuses
 * the fulfil; S's commitment mined at h: R's sponsored claim goes out at
 * h's pass and waits in R's mempool.
 */
export async function stalledClaim(c: ISponsorWorld): Promise<{
	parent: Transaction;
	at: IOutpoint;
	h: number;
	E: number;
	claim: Transaction;
	change: IOutpoint;
}> {
	c.refuseFulfils(c.R);
	await pay(c, 0);
	const E = expiryOf(c, 0);
	const parent = c.exit(c.S);
	const at = outpointOf(parent, outputOfValue(parent, carrierSat(0)));
	const h = await c.mine(parent);
	const sent = c.spends(c.R, at);
	if (!sent.length) throw new Error('raise: no claim at h');
	const claim = sent[sent.length - 1];
	return { parent, at, h, E, claim, change: outpointOf(claim, 1) };
}

/** A direct selection on side i's provider: the outpoints it took, or its refusal. */
export async function selectDirect(
	c: ISponsorWorld,
	i: 0 | 1,
	target: bigint,
	ratePerKw: number,
	opts?: Record<string, unknown>
): Promise<string[]> {
	return (c.node(i) as Any).fundingProvider
		.selectFeeBumpInputs(target, ratePerKw, opts)
		.then(
			(x: { inputs: { prevTx: Buffer; prevOutputIndex: number }[] }) =>
				x.inputs.map(
					(input) =>
						`${Transaction.fromBuffer(input.prevTx).getId()}:${
							input.prevOutputIndex
						}`
				),
			(e: Error) => ['refused: ' + e.message]
		);
}
