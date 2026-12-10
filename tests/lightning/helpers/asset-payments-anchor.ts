/**
 * #2187 Step 6c4, contract section 11 with v1.1: the anchor child's reads
 * on 6c1's held world (helpers/asset-payments-held.ts): a commitment in a
 * side's mempool, this side's anchor on it, the recorded children, the
 * builder's anchor claim and the package's rate. Code that does not exist
 * on the base is reached by name and fails with "not implemented: <name>".
 */
import { createHash } from 'crypto';
import { Transaction } from 'bitcoinjs-lib';
import type { IFinalOutputClaim } from '../../../src/lightning/chain/final-output-claims';
import { matchedAssetPayoutViews } from '../../../src/lightning/chain/asset-splice-output-view';
import { DESTINATION, chainOf } from './asset-payments-chain';
import { notImplemented, type ISponsorWorld } from './asset-payments-sponsor';
import { RBF, stall } from './asset-payments-raise';
import { member } from './asset-payments-held';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

/** T1 (section 6), as a literal. */
export const ANCHOR_WAITS = 'Asset HTLC anchor child waits: ';

const sha = (text: string): string =>
	createHash('sha256').update(text).digest('hex');

/** 4.1's key of child n of the anchor on `txid`, as a literal rule. */
export const anchorChildKey = (txid: string, n: number): string =>
	sha('asset-anchor-child/' + txid + '/' + n);

/** 4.1's key of the end of a funding outpoint, as a literal rule. */
export const anchorEndedKey = (txid: string, index: number): string =>
	sha('asset-anchor-ended/' + txid + ':' + index);

/**
 * Settles until no claim call of the profile runs on either side (the
 * node's `profileClaimCalls`, the anchor's hook among them) for two
 * rounds: their wallet calls outlast a block's settle.
 */
export async function passes(c: ISponsorWorld): Promise<void> {
	let quiet = 0;
	for (let n = 0; n < 60 && quiet < 2; n++) {
		await c.w.settle();
		const busy = ([0, 1] as const).some(
			(i) =>
				(((c.node(i) as Any).profileClaimCalls as Set<string>)?.size ?? 0) > 0
		);
		quiet = busy ? 0 : quiet + 1;
	}
}

/** `stall` (helpers/asset-payments-raise.ts), then the anchor's passes settled. */
export async function block(
	c: ISponsorWorld,
	to: number,
	o: { skip?: boolean } = {}
): Promise<void> {
	await stall(c, to, o);
	await passes(c);
}

/**
 * Side `holder`'s commitment, broadcast through side i's backend (R by
 * default); the pass its entry starts settled.
 */
export async function inMempool(
	c: ISponsorWorld,
	holder: 0 | 1,
	i: 0 | 1 = c.R
): Promise<Transaction> {
	const parent = c.exit(holder);
	await (c.node(i) as Any)._chainBackend.broadcastTransaction(parent.toHex());
	await passes(c);
	return parent;
}

/** Side i's recorded children of the anchor on `commitment`, in n order. */
export function anchorKids(
	c: ISponsorWorld,
	i: 0 | 1,
	commitment: Transaction
): Transaction[] {
	const records = c.records(i);
	const found: Transaction[] = [];
	for (let n = 0; ; n++) {
		const r = records.find(
			(x) => x.template === anchorChildKey(commitment.getId(), n)
		);
		if (!r) return found;
		found.push(Transaction.fromHex(r.raw));
	}
}

/** Side i's anchor on `parent`: its index and whose commitment it is. */
export function anchorOf(
	c: ISponsorWorld,
	i: 0 | 1,
	parent: Transaction
): { index: number; holder: 'local' | 'remote' } {
	const [match] = matchedAssetPayoutViews(c.store(i), c.w.p.id, parent);
	const index =
		match.holder === 'remote'
			? match.view.outputMap.anchorRemote
			: match.view.outputMap.anchorLocal;
	if (index === undefined) throw new Error('anchor: none on the commitment');
	return { index, holder: match.holder };
}

/** Side i's builder on `parent` at `rate`, read directly (no filter). */
export function builderClaims(
	c: ISponsorWorld,
	i: 0 | 1,
	parent: Transaction,
	rate = 10
): IFinalOutputClaim[] {
	return (c.node(i) as Any).chainWatcher.finalOutputClaims(
		c.w.p.channelId,
		parent,
		DESTINATION,
		rate,
		undefined,
		undefined
	) as IFinalOutputClaim[];
}

/** Side i's anchor claim on `parent` (section 1), by its member. */
export function anchorClaimOf(
	c: ISponsorWorld,
	i: 0 | 1,
	parent: Transaction,
	rate = 10
): IFinalOutputClaim {
	const found = builderClaims(c, i, parent, rate).find(
		(x) => (x as Any).anchor !== undefined
	);
	return found ?? notImplemented('assetAnchorClaim');
}

/** The funding output's value side i's watcher holds. */
export function fundingValueOf(c: ISponsorWorld, i: 0 | 1): number {
	const watched = [
		...member<Map<string, Any>>(
			(c.node(i) as Any).chainWatcher,
			'watchedFundings'
		).values()
	].find((x) => x.finalFundingValueSat !== undefined);
	return watched.finalFundingValueSat as number;
}

/** The commitment's fee: the funding value less its outputs. */
export const commitmentFee = (
	parent: Transaction,
	fundingValue: number
): number => fundingValue - parent.outs.reduce((a, o) => a + o.value, 0);

/** The package rate of `parent` and `child`, the child paying `childFee`, sat/vB. */
export const packageRate = (
	parent: Transaction,
	fundingValue: number,
	child: Transaction,
	childFee: number
): number =>
	(commitmentFee(parent, fundingValue) + childFee) /
	(parent.virtualSize() + child.virtualSize());

/** A child's vsize as 3.3 measures it: a 64-byte input 0 and n coins, one P2WPKH output. */
export function measuredChild(n: number): number {
	const t = new Transaction();
	t.version = 2;
	for (let k = 0; k <= n; k++) t.addInput(Buffer.alloc(32, k + 1), 0, RBF);
	t.addOutput(Buffer.concat([Buffer.of(0, 20), Buffer.alloc(20)]), 1_000);
	t.setWitness(0, [Buffer.alloc(64)]);
	for (let k = 1; k <= n; k++)
		t.setWitness(k, [Buffer.alloc(72), Buffer.alloc(33)]);
	return t.virtualSize();
}

/** Each side's `selectFeeBumpInputs` options, through a provider wrap. */
export function optsRecorder(): {
	opts: [Any[], Any[]];
	wrap: (p: Any, i: 0 | 1) => void;
} {
	const opts: [Any[], Any[]] = [[], []];
	return {
		opts,
		wrap: (p: Any, i: 0 | 1): void => {
			const select = p.selectFeeBumpInputs.bind(p);
			p.selectFeeBumpInputs = (
				target: bigint,
				kw: number,
				o?: Any
			): Promise<unknown> => {
				opts[i].push(o === undefined ? undefined : { ...o });
				return select(target, kw, o);
			};
		}
	};
}

/** Side i's published spends of the anchor `index` on `parent`, as txids. */
export const anchorSpends = (
	c: ISponsorWorld,
	i: 0 | 1,
	parent: Transaction,
	index: number
): string[] =>
	c.spends(i, { txid: parent.getId(), index }).map((t) => t.getId());

/** An input's outpoint as text. */
export const inputText = (input: { hash: Buffer; index: number }): string =>
	Buffer.from(input.hash).reverse().toString('hex') + ':' + input.index;

/** CA's module (section 1.2), by its path: the base has none. */
export function anchorModule(): { assetAnchorClaim: (...a: Any[]) => unknown } {
	let found: Any;
	try {
		// eslint-disable-next-line @typescript-eslint/no-var-requires
		found = require('../../../src/lightning/chain/asset-anchor-child');
	} catch {
		found = undefined;
	}
	if (typeof found?.assetAnchorClaim !== 'function')
		notImplemented('assetAnchorClaim');
	return found;
}

/**
 * `drop` (helpers/asset-payments-sponsor.ts), and side i's chain forgets
 * the transaction's history too, as a server forgets an evicted one, so
 * the funding scan reads the spend that stands.
 */
export function evict(c: ISponsorWorld, i: 0 | 1, txid: string): void {
	c.drop(i, txid);
	const chain = chainOf(c.node(i)) as Any;
	for (const set of chain.byScript.values()) set.delete(txid);
}
