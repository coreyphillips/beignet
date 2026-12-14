/**
 * #2187 Step 6d, contract section 11 with v1.1: the anchor groups' end on
 * any spend of the funding outpoint (3.1 with v1.1 MUST-4 and NIT-12/13)
 * and an asset splice of a channel of the private splice profile with
 * HTLCs (section 18's S1 and K20), on 6c4's held world
 * (helpers/asset-payments-held.ts, helpers/asset-payments-anchor.ts).
 *
 * The splice is #2151 Step 5c2b1's record splice host
 * (helpers/record-splice-host.ts) with two additions a host of a channel
 * with HTLCs makes: its parent balances count each HTLC's units on the
 * side that offered it, and its exit evidence names each HTLC's leaves
 * from the parent member's recovery views (as
 * asset-splice-nonzero-parent.test.ts does). Its coin is seeded on the
 * world's chains, so the node's input verifier finds it unspent.
 */
import { Transaction } from 'bitcoinjs-lib';
import { expect } from 'chai';
import type { ChannelManager } from '../../../src/lightning/channel/channel-manager';
import type { SqliteStorage } from '../../../src/lightning/storage/sqlite-storage';
import { assembledChildOf } from './conversion-lock';
import { evict, inputText } from './asset-payments-anchor';
import type { ISponsorWorld } from './asset-payments-sponsor';
import {
	installRecordSplice,
	parentMember,
	RECORD_SPLICE,
	spliceCoin,
	type RecordSpliceCalls
} from './record-splice-host';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

/** `tx` confirmed in the book at its tip, on every chain. */
export function seedBook(c: ISponsorWorld, tx: Transaction): void {
	c.book.confirmed.push({ tx, height: c.book.tip });
	for (const chain of c.book.chains.values())
		(c.book as Any).seedAt(chain, tx, c.book.tip);
}

/** Side i's final storage, as the node's manager holds it. */
export const managerStore = (c: ISponsorWorld, i: 0 | 1): SqliteStorage =>
	(c.manager(i) as Any).config.finalOpening.storage as SqliteStorage;

/** The record splice host on both sides, with a host's HTLC additions. */
export function installHtlcSplice(
	c: ISponsorWorld,
	label: string
): [RecordSpliceCalls, RecordSpliceCalls] {
	const calls = installRecordSplice(c.w.p, label);
	for (const i of [0, 1] as const) {
		const h = c.w.p.dualFunding[i] as Any;
		const store = c.w.p.stores[i];
		const id = c.w.p.id;
		const describe = h.describeSplice;
		h.describeSplice = async (...a: unknown[]): Promise<Any> => {
			const d = await describe(...a);
			const issuance = d.parentBalances.issuances[0];
			for (const x of d.parentBalances.htlcs)
				for (const al of x.allocations)
					if (al.assetId === issuance.assetId)
						issuance[x.offeredBy] -= al.units;
			return d;
		};
		const leavesOf = (m: Any, holder: 'local' | 'remote'): Any[] =>
			(holder === 'local' ? m.localRecovery : m.remoteRecovery).htlcs.flatMap(
				(a: Any): Any[] =>
					a.outputLeaf && a.secondLevelLeaf
						? [
								{
									id: a.id,
									offeredBy: a.offeredBy,
									output: a.outputLeaf,
									secondLevel: a.secondLevelLeaf
								}
						  ]
						: []
			);
		const verify = h.verifySpliceExits;
		h.verifySpliceExits = async (
			ctx: Any,
			...rest: unknown[]
		): Promise<Any> => {
			const e = await verify(ctx, ...rest);
			const m = parentMember(store, id, ctx.oldOutpoint);
			for (const name of ['parent', 'candidate'])
				for (const holder of ['local', 'remote'] as const)
					e[name][holder].htlcs = leavesOf(m, holder);
			return e;
		};
		const retain = h.retainSpliceExits;
		h.retainSpliceExits = async (
			ctx: Any,
			views: Any,
			exact: Any
		): Promise<Any> => {
			const r = await retain(ctx, views, exact);
			const m = parentMember(store, id, ctx.oldOutpoint);
			for (const holder of ['local', 'remote'] as const) {
				const key = holder === 'local' ? 'localRecovery' : 'remoteRecovery';
				const v = views.candidate[holder];
				r.candidate[key].htlcs = m[key].htlcs.map(
					(x: Any): Any => ({
						...x,
						outputIndex:
							v.htlcOutputs.find(
								(o: Any): boolean =>
									String(o.htlc.id) === x.id && o.htlc.offeredBy === x.offeredBy
							)?.outputIndex ?? null
					})
				);
			}
			return r;
		};
	}
	return calls;
}

/** Side `from`'s asset splice start, through its manager: 'ok' or its throw's text. */
export async function startSplice(
	m: ChannelManager,
	channelId: Buffer
): Promise<string> {
	try {
		await m.startAssetSplice(channelId, {
			fundingFeeratePerkw: RECORD_SPLICE.feerate,
			minimumDepth: 3
		});
		return 'ok';
	} catch (e) {
		return 'throws: ' + (e instanceof Error ? e.message : String(e));
	}
}

/** Settle until both sides hold the assembled splice child (or `ms` pass). */
export async function assembled(
	c: ISponsorWorld,
	ms = 20_000
): Promise<Transaction | undefined> {
	const t0 = Date.now();
	const both = (): boolean =>
		!!assembledChildOf({ p: c.w.p } as never, 0) &&
		!!assembledChildOf({ p: c.w.p } as never, 1);
	while (Date.now() - t0 < ms && !both()) {
		await new Promise<void>((r): void => {
			setTimeout(r, 200);
		});
		await c.w.settle();
	}
	return assembledChildOf({ p: c.w.p } as never, c.R);
}

/**
 * An asset splice of the channel, started by S (the opener) with the
 * coin of `label` seeded: both sides hold its assembled child (asserted),
 * which leaves both mempools, so a commitment of the old funding can go
 * in first. Returns the child.
 */
export async function splicedChild(
	c: ISponsorWorld,
	label: string
): Promise<Transaction> {
	seedBook(c, spliceCoin(label));
	installHtlcSplice(c, label);
	const out = await startSplice(c.manager(c.S), c.w.p.channelId);
	expect(out, label + ': S starts the asset splice').to.equal('ok');
	const child = await assembled(c);
	expect(child, label + ': both sides hold the assembled child').to.not.equal(
		undefined
	);
	for (const i of [0, 1] as const) evict(c, i, child!.getId());
	return child!;
}

/**
 * A spend of the funding outpoint `parent` spends (its input 0) that is no
 * commitment: one input with a two-element witness the chain's judge takes,
 * and one output. A stand-in for a splice or a conversion successor, which
 * the watcher's scan classifies by the manager's answer.
 */
export function standInSpend(parent: Transaction, tag: number): Transaction {
	const tx = new Transaction();
	tx.version = 2;
	tx.addInput(Buffer.from(parent.ins[0].hash), parent.ins[0].index, 0xfffffffd);
	tx.addOutput(
		Buffer.concat([Buffer.of(0x51, 0x20), Buffer.alloc(32, tag)]),
		100_000
	);
	tx.setWitness(0, [Buffer.alloc(64, tag), Buffer.from([0x51])]);
	return tx;
}

/** The funding outpoint a commitment spends, as `txid:index`. */
export const fundingOf = (parent: Transaction): string =>
	inputText(parent.ins[0]);

/**
 * The output-claim reads of side i's store through the branch readers
 * (`finalOutputClaimRecords`), counted from now on.
 */
export function countRecordReads(store: SqliteStorage): { reads: number } {
	const count = { reads: 0 };
	const own = store as unknown as Record<symbol, unknown>;
	const key = Object.getOwnPropertySymbols(store).find(
		(s): boolean => s.description === 'final-branch-readers'
	);
	if (!key) throw new Error('the store has no branch readers');
	const get = own[key] as () => Record<string, unknown>;
	Object.defineProperty(store, key, {
		configurable: true,
		enumerable: false,
		value: (): unknown =>
			new Proxy(get(), {
				get(target, k): unknown {
					const v = target[k as string];
					if (k === 'finalOutputClaimRecords')
						return (id: string): unknown => {
							count.reads++;
							return (v as (id: string) => unknown).call(target, id);
						};
					return typeof v === 'function'
						? (v as (...a: unknown[]) => unknown).bind(target)
						: v;
				}
			})
	});
	return count;
}
