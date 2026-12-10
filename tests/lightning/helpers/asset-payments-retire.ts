/**
 * #2187 Step 6c3 (contract section 8 with v1.1): the dead payout's world.
 * The host stand-in gains `retireHtlcPayout` opt-in (section 2.5): it
 * drops `kept`'s entry of the outpoint and records each call. Its
 * `restoreOutputReceipt` does nothing (v1.1 SHOULD-5), so a test proves
 * only the engine's side of an import. Keys and texts are literals.
 */
import { createHash } from 'crypto';
import { Transaction } from 'bitcoinjs-lib';
import { chainOf, DESTINATION, PERMISSIVE } from './asset-payments-chain';
import type { IOutpoint, ISponsorWorld } from './asset-payments-sponsor';
import {
	pointOf,
	stalledClaim,
	type IRaiseWorld
} from './asset-payments-raise';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const sha = (text: string): string =>
	createHash('sha256').update(text).digest('hex');

/** T10 (v1.1 NIT-4): a slot's generation that is not 1 to 65,535. */
export const T10 = 'Asset payout requires a valid generation';

/** The full T5 of `at` on the channel `id` (section 3). */
export const t5 = (id: string, at: IOutpoint): string =>
	"Asset HTLC claim waits for a wallet coin: the wallet coin selected for the claim is no longer the wallet's (channel " +
	id +
	', output ' +
	at.txid +
	':' +
	at.index +
	')';

/** 2.1's retirement record of generation `k` of `o`, as a literal rule. */
export const retiredKey = (o: IOutpoint, k: number): string =>
	sha('asset-htlc-retired/' + o.txid + ':' + o.index + '/' + k);

/** 2.1's selection key of generation `g` of `o`: 0 is the base's form. */
export const selectionKeyAt = (o: IOutpoint, g: number): string =>
	sha('asset-htlc-fee-input/' + o.txid + ':' + o.index + (g ? '/' + g : ''));

/** Side i's host retirements, as "<id> <parent>:<index>". */
export interface IRetireHost {
	calls: string[];
	/** The next call throws "test: retire throws once". */
	throwOnce: boolean;
}

/** Side i's host gains `retireHtlcPayout` (section 2.5). */
export function retiring(c: ISponsorWorld, i: 0 | 1): IRetireHost {
	const state: IRetireHost = { calls: [], throwOnce: false };
	const host = c.w.p.dualFunding[i] as Any;
	host.retireHtlcPayout = (id: string, parent: string, index: number): void => {
		state.calls.push(id + ' ' + parent + ':' + index);
		if (state.throwOnce) {
			state.throwOnce = false;
			throw new Error('test: retire throws once');
		}
		c.host[i].kept.delete(parent + ':' + index);
	};
	return state;
}

/**
 * Probe 6c3-3's other spend: `tx` dropped from R's mempool, then its
 * input `n` (default 1) spent by another transaction paying `to` (default
 * a script of no wallet's), mined. Returns that spend.
 */
export async function goneCoin(
	c: ISponsorWorld,
	tx: Transaction,
	o: { n?: number; to?: Buffer } = {}
): Promise<Transaction> {
	const input = tx.ins[o.n ?? 1];
	c.drop(c.R, tx.getId());
	// A server's history forgets a transaction its mempool dropped; the
	// test chain's index keeps it, and the watcher's history loop would
	// stop at its lookup.
	const chain = chainOf(c.node(c.R)) as unknown as {
		byScript: Map<string, Set<string>>;
	};
	for (const known of chain.byScript.values()) known.delete(tx.getId());
	const other = new Transaction();
	other.version = 2;
	other.addInput(Buffer.from(input.hash), input.index);
	other.addOutput(o.to ?? DESTINATION, 1_000);
	await c.book.mine(other, PERMISSIVE);
	return other;
}

/** Side i's generation of `at`: its retirement records counted from 0. */
export function generationOf(
	c: ISponsorWorld,
	i: 0 | 1,
	at: IOutpoint
): number {
	const keys = new Set(c.records(i).map((r) => r.template));
	let g = 0;
	while (keys.has(retiredKey(at, g))) g++;
	return g;
}

/** Side i's record under `key`, raw, if written. */
export const recordOf = (
	c: ISponsorWorld,
	i: 0 | 1,
	key: string
): string | undefined => c.records(i).find((r) => r.template === key)?.raw;

/** Side i's payout slot of `at` at generation `g` (section 2.6). */
export const slotOf = (
	c: ISponsorWorld,
	i: 0 | 1,
	at: IOutpoint,
	g: number
): Buffer | null =>
	(c.store(i) as Any).assetOpeningPayout(
		c.w.p.id,
		at.txid,
		undefined,
		at.index,
		undefined,
		g
	);

/** While `hidden` holds an outpoint, side i's wallet does not list it. */
export function hideCoins(c: ISponsorWorld, i: 0 | 1): Set<string> {
	const hidden = new Set<string>();
	const w = c.wallet[i].wallet as Any;
	const list = w.listUtxos.bind(w);
	w.listUtxos = (): Any[] =>
		list().filter((u: Any) => !hidden.has(u.tx_hash + ':' + u.tx_pos));
	return hidden;
}

/** Side i's restores of `point`: each with its spentBy, and whether it restored. */
export const restoresOf = (
	c: { restores: [Any[], Any[]] },
	i: 0 | 1,
	point: string
): { spentBy?: string[]; ok: boolean }[] =>
	c.restores[i]
		.filter((x: Any) => x.inputs.includes(point))
		.map((x: Any) => ({ spentBy: x.spentBy, ok: x.ok }));

/**
 * Probe 6c3-3's world on side R: `stalledClaim`, a prune that holds its
 * coin, then that coin gone (`goneCoin`) at `T0`, whose pass is the
 * first to read it gone. `other` is R's other funded coin, if any; `n`
 * and `w` count R's spends of `at` and T1 lines before `T0`.
 */
export async function goneClaim(c: IRaiseWorld): Promise<{
	claim: Transaction;
	at: IOutpoint;
	first: string;
	other: string | undefined;
	n: number;
	w: number;
	T0: number;
}> {
	const R = c.R;
	const coins = c.wallet[R].coins().map((u) => u.tx_hash + ':' + u.tx_pos);
	const { claim, at } = await stalledClaim(c);
	const first = pointOf(claim.ins[1]);
	await (c.node(R) as Any).fundingProvider.prunePledges();
	if (!(c.node(R) as Any).fundingProvider.sponsorHeld.has(first))
		throw new Error('goneClaim: the coin is not held');
	const n = c.spends(R, at).length;
	const w = c.waits(R).length;
	await goneCoin(c, claim);
	const other = coins.find((p) => p !== first);
	return { claim, at, first, other, n, w, T0: c.book.tip };
}
