/**
 * #2308: the shared set-up of the wallet input release tests. One giver
 * with two channels to the same peer (the conversion pair's
 * `extraChannel`), whose conversion on the first channel ends, and the
 * probes of its device's `wallet-input/` bindings.
 *
 * The members the fix adds are reached through casts, so on the base a
 * case fails at the assertion that names the member ("not implemented:
 * ..."), not at load. Names the fix leaves open are assumed here, in one
 * place:
 * - the device's `releaseFundingInputs(key, outpoints, family)`, which
 *   claims `wallet-release/<key>` and answers false when it was claimed;
 * - the store's start pass `releaseEndedConversionInputs()`, reached
 *   through `finalBranchReaders`.
 */
import { createHash, randomBytes } from 'crypto';
import { expect } from 'chai';
import type Database from 'better-sqlite3';
import type { FinalOpeningAuthority } from '../../../src/lightning/storage/final-opening-authority';
import { finalBranchReaders } from '../../../src/lightning/storage/final-branch-readers';
import type { SqliteStorage } from '../../../src/lightning/storage/sqlite-storage';
import {
	coinOutpoint,
	startConversion,
	storeTerms,
	stubConversionDescription,
	stubSellerCoin,
	track,
	type IConversionPair,
	type IPairOptions
} from './conversion-managers';
import { abortsFrom, conversionEvents } from './conversion-signing';
import type { Scratch } from './channel-type-pairs';
import {
	CONFLICT_HEIGHT,
	deep,
	factsOf,
	portOf,
	revertedRows,
	twoCoins,
	verdictOn
} from './conversion-conflict';
import { cancelled, cancelPair, type ICancelPair } from './conversion-cancel';
import { settleLong } from './conversion-two-exits';

/** The device's refusal of a second family on one input. */
export const TRANSCRIPT_CHANGED = 'Opening signer transcript changed';

/** The giver's coin of the stub layouts, `<txid>:<vout>`. */
export const giverCoin = (): string => coinOutpoint(stubSellerCoin());

/** A store's device. */
export function deviceOf(store: SqliteStorage): FinalOpeningAuthority {
	return (store as unknown as { openingAuthority: FinalOpeningAuthority })
		.openingAuthority;
}

/** The device's claims table, by plain SQL. */
function deviceDb(store: SqliteStorage): Database.Database {
	return (deviceOf(store) as unknown as { db: Database.Database }).db;
}

/** The device's claim count. */
export function claimCount(store: SqliteStorage): number {
	return (
		deviceDb(store).prepare('SELECT COUNT(*) AS n FROM claims').get() as {
			n: number;
		}
	).n;
}

/** Every `wallet-release/` slot of the device, sorted. */
export function releaseSlots(store: SqliteStorage): string[] {
	return (
		deviceDb(store)
			.prepare(
				"SELECT slot FROM claims WHERE slot GLOB 'wallet-release/*' ORDER BY slot"
			)
			.all() as { slot: string }[]
	).map((r): string => r.slot);
}

/**
 * The family a final splice or a conversion of `channelId` binds its
 * wallet inputs to, as the signer hashes it: the channel, then the
 * parent's hash twice (the parent, and the shared input that spends it)
 * and the parent's output index.
 */
export function walletFamily(
	channelId: string,
	parent: { txid: string; outputIndex: number }
): string {
	const hash = Buffer.from(parent.txid, 'hex').reverse();
	return createHash('sha256')
		.update(
			Buffer.concat([
				Buffer.from('final-splice-wallet/'),
				Buffer.from(channelId, 'hex'),
				hash,
				hash,
				Buffer.from(String(parent.outputIndex))
			])
		)
		.digest('hex');
}

/** The channel's live parent, as the store reads it. */
export function parentOf(
	store: SqliteStorage,
	id: string
): { txid: string; outputIndex: number } {
	const f = store.loadFinalChannelType(id)!.funding;
	return { txid: f.txid, outputIndex: f.outputIndex };
}

/** A family no conversion or splice uses. */
export const otherFamily = (): string => randomBytes(32).toString('hex');

/**
 * Whether the device binds `outpoint` to `family`: 'binds', or 'throws:
 * <message>'. A bind that goes takes the slot.
 */
export function bindProbe(
	store: SqliteStorage,
	outpoint: string,
	family: string = otherFamily()
): string {
	try {
		deviceOf(store).bindFundingInputs([outpoint], family);
		return 'binds';
	} catch (e) {
		return 'throws: ' + (e instanceof Error ? e.message : String(e));
	}
}

type Release = (
	key: string,
	outpoints: readonly string[],
	family: string
) => boolean;

/** The device's release, asserted present. */
export function deviceRelease(store: SqliteStorage): Release {
	const device = deviceOf(store) as unknown as {
		releaseFundingInputs?: Release;
	};
	expect(
		device.releaseFundingInputs,
		'not implemented: FinalOpeningAuthority.releaseFundingInputs'
	).to.be.a('function');
	return device.releaseFundingInputs!.bind(device);
}

/** The store's start pass through its branch readers, asserted present. */
export function startPass(store: SqliteStorage): () => void {
	const readers = finalBranchReaders(store) as unknown as
		| { releaseEndedConversionInputs?: () => void }
		| undefined;
	expect(
		readers?.releaseEndedConversionInputs,
		'not implemented: IFinalBranchReaders.releaseEndedConversionInputs'
	).to.be.a('function');
	return readers!.releaseEndedConversionInputs!;
}

/** Both hosts answer the terms of whichever channel they are asked about. */
export function anyChannelTerms(p: IConversionPair): void {
	for (const i of [0, 1] as const)
		p.hosts[i].terms = (ctx, request): ReturnType<typeof storeTerms> =>
			storeTerms(p.stores[i], ctx.channelId, {
				reference: request.reference
			});
}

/** Both hosts describe the one-coin layout: the giver's coin only. */
export function oneCoin(p: IConversionPair): void {
	for (const h of p.hosts)
		h.describe = (ctx, _proposals, bitcoin): unknown =>
			stubConversionDescription(ctx, h.termsFor(ctx), bitcoin);
}

export interface IConversionOutcome {
	/** The giver's tx_abort texts. */
	aborts: string[];
	/** The giver's new rows in the channel's conversion scope. */
	kinds: string[];
}

/** Side 0 starts a conversion of channel `id`; the link runs until idle. */
export async function convert(
	p: IConversionPair,
	G: 0 | 1,
	id: string,
	reference: number
): Promise<IConversionOutcome> {
	const mark = p.link.sent.length;
	const rows = conversionEvents(p.stores[G], id).length;
	const run = track(
		startConversion(p.managers[0], Buffer.from(id, 'hex'), {
			reference: Buffer.alloc(8, reference)
		})
	);
	await p.settle();
	await run.done;
	await settleLong(p);
	return {
		aborts: abortsFrom(p, G, mark),
		kinds: conversionEvents(p.stores[G], id)
			.slice(rows)
			.map((e): string => e.kind)
	};
}

/**
 * A two-channel pair whose first channel holds a released to-asset
 * conversion in the two-coin layout (the giver's coin and the taker's),
 * both hosts answering terms for either channel.
 */
export async function twoChannelCancelPair(
	s: Scratch,
	options: IPairOptions = {}
): Promise<ICancelPair> {
	const x = await cancelPair(
		s,
		'plain',
		{ extraChannel: true, ...options },
		{ prepare: twoCoins }
	);
	anyChannelTerms(x.p);
	expect(
		factsOf(x, x.G).localInputs.length,
		'fixture: the giver holds one coin'
	).to.equal(1);
	return x;
}

/**
 * The taker cancels its own coin and the cancel reaches 6 deep: both sides
 * revert through the conflict exchange. The giver's coin is not spent, and
 * the engine holds it no more.
 */
export async function revertByTakerCancel(x: ICancelPair): Promise<void> {
	const index = factsOf(x, x.K).localInputs[0];
	const r = await cancelled(x, x.K);
	portOf(x, x.G).answer = deep(index, CONFLICT_HEIGHT);
	verdictOn(x, x.K, r.cancelTxid, index);
	await settleLong(x.p);
	for (const i of [x.G, x.K])
		expect(
			revertedRows(x, i),
			'fixture: side ' + i + ' reverted'
		).to.deep.equal([
			{ conflictTxid: r.cancelTxid, inputIndex: index, height: CONFLICT_HEIGHT }
		]);
	expect(
		x.p.stores[x.G].loadFinalSpliceWalletOutpoints().has(giverCoin()),
		'fixture: the engine holds the giver coin no more'
	).to.equal(false);
}
