/**
 * #2241: the shared set-up of the fee-only replacement tests. A released
 * pair whose hosts take the higher fee of a replacement out of the payer's
 * change, as `ctx.replaces` asks, and the readers the cases compare.
 */
import { expect } from 'chai';
import * as bitcoin from 'bitcoinjs-lib';
import type { SqliteStorage } from '../../../src/lightning/storage/sqlite-storage';
import type { IReleasedFinalConversion } from '../../../src/lightning/storage/final-conversion-exits';
import type { Scratch } from './channel-type-pairs';
import {
	conversionTransportOf,
	STUB_FEE_SATS,
	type IConversionPair,
	type IPairOptions
} from './conversion-managers';
import type { IConversionDescription } from './conversion-modules';
import { bumpPair } from './conversion-bump';
import type { ICancelPair, ICancelPairOptions } from './conversion-cancel';
import { HeaderChain, settleLong } from './conversion-two-exits';
import {
	lockDepthOf,
	PAIR_HEIGHT,
	type ILockRun,
	type PairKind
} from './conversion-lock';

/** The rate the cases replace at: the stub terms' is 1,000 sat/kw. */
export const REPLACE_FEERATE = 3000;

/**
 * Both hosts describe a replacement's layout as the first one's, with the
 * payer's change paying for the higher fee. `spoil` changes what a
 * replacement describes, for the refusals.
 */
export function replaceable(
	p: IConversionPair,
	spoil: (d: IConversionDescription) => IConversionDescription = (d) => d
): void {
	const change = (o: IConversionDescription['outputs'][number]): boolean =>
		o.kind === 'change';
	for (const h of p.hosts) {
		const describe = h.describe;
		h.describe = (ctx, proposals, facts): unknown =>
			Promise.resolve(describe(ctx, proposals, facts)).then(
				(d): IConversionDescription => {
					const out = d as IConversionDescription;
					if (!ctx.replaces) return out;
					// The stub's replacement pays a tenth over its rate at 1,000 wu.
					const extra =
						BigInt(Math.ceil(h.termsFor(ctx).fees.feeratePerKw * 1.1)) -
						STUB_FEE_SATS;
					const at = out.outputs.findIndex(change);
					return spoil({
						...out,
						outputs: out.outputs.map((o, n) =>
							n === at ? { ...o, valueSats: o.valueSats - extra } : o
						)
					});
				}
			);
	}
}

/** A released pair (6d's, whose giver pays) with replaceable hosts. */
export function replacePair(
	s: Scratch,
	kind: PairKind,
	options: IPairOptions = {},
	how: ICancelPairOptions & {
		spoil?: (d: IConversionDescription) => IConversionDescription;
	} = {}
): Promise<ICancelPair> {
	const { spoil, ...rest } = how;
	return bumpPair(s, kind, options, {
		...rest,
		prepare: (p): void => {
			rest.prepare?.(p);
			replaceable(p, spoil);
		}
	});
}

/** Side i's replacement: its result, or its refusal's text, once the link is idle. */
export async function replaceOn(
	x: Pick<ICancelPair, 'p'>,
	i: 0 | 1,
	options: { feeratePerKw?: number } = { feeratePerKw: REPLACE_FEERATE }
): Promise<{ attempt?: string; error?: string }> {
	let out: { attempt?: string; error?: string };
	try {
		out = await x.p.managers[i].replaceConversion(x.p.channelId, options);
	} catch (error) {
		out = { error: error instanceof Error ? error.message : String(error) };
	}
	await settleLong(x.p);
	return out;
}

/** Side i's live released candidates, oldest first. */
export const releasesOf = (
	x: Pick<ICancelPair, 'p'>,
	i: 0 | 1
): IReleasedFinalConversion[] => x.p.stores[i].releasedFinalConversions(x.p.id);

/** Side i's candidate as it holds it signed. */
export function signedRelease(
	r: IReleasedFinalConversion
): bitcoin.Transaction {
	const raw = r.funding.role === 'taker' ? r.funding.transaction : r.funded;
	if (!raw) throw new Error('fixture: the candidate is not signed here');
	return bitcoin.Transaction.fromHex(raw);
}

/** A release's whole fee. */
export const feeOf = (r: IReleasedFinalConversion): bigint =>
	r.funding.values.reduce((a, v): bigint => a + BigInt(v), 0n) -
	bitcoin.Transaction.fromHex(r.funding.unsigned).outs.reduce(
		(a, o): bigint => a + BigInt(o.value),
		0n
	);

/** The channel listing's `conversion` of side i, as the transport answers it. */
export const statusOn = (
	x: Pick<ICancelPair, 'p'>,
	i: 0 | 1
): Record<string, unknown> =>
	(
		conversionTransportOf(x.p.managers[i]) as unknown as {
			status(id: string): Record<string, unknown> | undefined;
		}
	).status(x.p.id) ?? {};

/** A lock run over the released candidate `r`, whose block is one above the pair's. */
export function runOf(
	x: ICancelPair,
	r: IReleasedFinalConversion,
	store: SqliteStorage = x.p.stores[x.G]
): ILockRun {
	const depth = lockDepthOf(store, x.p.id);
	const height = PAIR_HEIGHT + 1;
	const chain = new HeaderChain();
	chain.include(r.candidate, height, height + depth - 1);
	return { ...x, cand: r.candidate, chain, height, depth, digest: r.digest };
}

/** Both sides hold the same two candidates, the second naming the first, and both signed. */
export async function replaced(
	x: ICancelPair,
	feeratePerKw = REPLACE_FEERATE
): Promise<[IReleasedFinalConversion, IReleasedFinalConversion]> {
	const out = await replaceOn(x, x.G, { feeratePerKw });
	expect(out.error, 'the replacement starts').to.equal(undefined);
	for (const i of [x.G, x.K] as const) {
		const all = releasesOf(x, i);
		expect(all, 'side ' + i + ' holds both candidates').to.have.length(2);
		expect(all[1].funding.replaces).to.equal(all[0].digest);
		signedRelease(all[0]);
		signedRelease(all[1]);
	}
	const [g, k] = [releasesOf(x, x.G), releasesOf(x, x.K)];
	expect(g.map((r) => r.candidate)).to.deep.equal(k.map((r) => r.candidate));
	return [g[0], g[1]];
}
