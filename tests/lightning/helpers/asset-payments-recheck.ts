/**
 * Issue #2398: a forward world (helpers/asset-payments-forward.ts, or the
 * mixed one) whose profile channel lives on an adopted asset splice, with
 * each node's inclusion reads of that splice in the test's hands.
 *
 * The splice is helpers/asset-payments-anchor-6d.ts's: B starts it after one
 * settled payment, so its parent member is a committed round's, and it is
 * mined and locked on the world's chain. The checks are the chain watcher's
 * own, through the real coordinator: its 60 second one (`recheck`) and the
 * one each block starts. A held read leaves its check running.
 *
 * Texts are literals in the tests.
 */
import { expect } from 'chai';
import type { Transaction } from 'bitcoinjs-lib';
import type { LightningNode } from '../../../src/lightning/node/lightning-node';
import type { IAssetSpliceInclusionRecovery } from '../../../src/lightning/chain/asset-splice-inclusion';
import type { IAssetSpliceAnchor } from '../../../src/lightning/channel/asset-splice-lock';
import type { Scratch } from './channel-type-pairs';
import { chainOf, onChainWorld, type ChainBook } from './asset-payments-chain';
import {
	profileForwardWorld,
	type IProfileForwardWorld,
	type IProfileForwardWorldOptions
} from './asset-payments-forward';
import { endsText, hex8, reasonsSince } from './asset-payments-forward-across';
import { channelViewOf } from './asset-payments-node';
import { splicedChild } from './asset-payments-anchor-6d';
import { block } from './asset-payments-anchor';
import type { ISponsorWorld } from './asset-payments-sponsor';
import { assetFundingOf } from './conversion-lock';
import { HeaderChain } from './conversion-two-exits';

/** temporary_channel_failure. */
export const TCF = 0x1000 | 7;
/** PROFILE_FORWARD_TEXTS.takesNone, as a literal. */
export const TAKES_NONE =
	'the outgoing channel of the private splice profile takes no new HTLC now';
/** `heldOn` of a side with nothing on the channel and no round. */
export const QUIET = { htlcs: 0, outbox: 0, roundInProgress: false };

/** One read that waits for the test. */
interface IHeldRead {
	prove(): void;
	refuse(error: Error): void;
}

/**
 * Both nodes' inclusion reads, from one header chain that follows the
 * world's tip. A side's reads can be held; each waits until the test
 * proves it, as the chain then stands, or refuses it.
 */
export class SpliceReads {
	readonly chain = new HeaderChain();
	/** The world's tip, set once the world is built. */
	tip: () => number = (): number => 0;
	private readonly holding: [boolean, boolean] = [false, false];
	private readonly held: [IHeldRead[], IHeldRead[]] = [[], []];

	/** Side i's build reads from here. */
	install(node: LightningNode, i: 0 | 1): void {
		const backend = (
			node as unknown as { _chainBackend: Record<string, unknown> }
		)._chainBackend;
		backend.getAssetSpliceInclusion = (
			txid: string,
			height: number,
			recovery?: IAssetSpliceInclusionRecovery
		): Promise<IAssetSpliceAnchor> => {
			const read = async (): Promise<IAssetSpliceAnchor> => {
				this.chain.extend(this.tip());
				return this.chain.prove(txid, height, recovery);
			};
			if (!this.holding[i]) return read();
			return new Promise((resolve, reject): void => {
				this.held[i].push({
					prove: (): void => void read().then(resolve, reject),
					refuse: reject
				});
			});
		};
	}
	/** Side i's reads wait from now on. */
	hold(i: 0 | 1): void {
		this.holding[i] = true;
	}
	/** How many of side i's reads wait. */
	waiting(i: 0 | 1): number {
		return this.held[i].length;
	}
	/** Answer each of side i's reads that waits, and the later ones at once. */
	prove(i: 0 | 1): void {
		this.holding[i] = false;
		for (const read of this.held[i].splice(0)) read.prove();
	}
	/** Refuse each of side i's reads that waits; the later ones still wait. */
	refuse(i: 0 | 1): void {
		for (const read of this.held[i].splice(0))
			read.refuse(new Error('test: no inclusion'));
	}
	/** Never answer side i's reads that wait: those of a process that ends. */
	forget(i: 0 | 1): void {
		this.held[i].splice(0);
	}
}

export interface IRecheckWorld {
	w: IProfileForwardWorld;
	book: ChainBook;
	reads: SpliceReads;
	/** The adopted splice and its block's height. */
	splice: Transaction;
	height: number;
	/** Side i's watcher runs its 60 second recheck (B's by default). */
	recheck(i?: 0 | 1): Promise<void>;
	/** The same with side i's reads held: its check is left running. */
	leaveChecking(i?: 0 | 1): Promise<void>;
	/** One block on every chain, which starts a check of its own. */
	block(): Promise<void>;
}

/** What `splicedChild` and `block` read of a sponsor world, over a forward world. */
function asSponsorWorld(
	w: IProfileForwardWorld,
	book: ChainBook,
	jump: (height: number) => Promise<void>
): ISponsorWorld {
	const side = (i: 0 | 1): IProfileForwardWorld['B'] =>
		i === w.B.side ? w.B : w.C;
	return {
		w: { p: w.p, settle: (): Promise<void> => w.settle(), jump },
		book,
		S: w.B.side,
		R: w.C.side,
		node: (i: 0 | 1): LightningNode => side(i).node,
		manager: (i: 0 | 1): unknown => side(i).manager,
		store: (i: 0 | 1): unknown => side(i).store,
		drop: (i: 0 | 1, txid: string): void => {
			const chain = chainOf(side(i).node) as unknown as {
				mempool: Map<string, { tx: Transaction }>;
				spentBy: Map<string, string>;
			};
			const entry = chain.mempool.get(txid);
			if (!entry) return;
			chain.mempool.delete(txid);
			for (const [point, by] of [...chain.spentBy])
				if (by === txid) chain.spentBy.delete(point);
		}
	} as unknown as ISponsorWorld;
}

/** Whether the splice is taken to its lock (the default), or left mined. */
interface ISpliceOptions {
	lock?: boolean;
}

/**
 * Take a forward world's profile channel to an adopted asset splice: one
 * payment of the lane F to C, then the splice, locked on both sides.
 */
export async function spliceForwardWorld(
	w: IProfileForwardWorld,
	book: ChainBook,
	reads: SpliceReads,
	jump: (height: number) => Promise<void>,
	label: string,
	o: ISpliceOptions = {}
): Promise<IRecheckWorld> {
	reads.tip = (): number => book.tip;
	payThrough(w);
	await w.settle();
	expect(w.lane.fulfilled.length, label + ': the first payment').to.equal(1);
	const c = asSponsorWorld(w, book, jump);
	const splice = await splicedChild(c, label);
	const height = book.tip + 1;
	reads.chain.include(splice.getId(), height);
	await book.mine(splice);
	if (o.lock !== false) {
		await block(c, height + 2);
		await block(c, height + 3);
	}
	for (const i of [0, 1] as const) {
		const { active, pending } = assetFundingOf({ p: w.p } as never, i);
		expect(
			[active, ...pending].map((x): boolean => x.startsWith(splice.getId())),
			`side ${i}: the splice ${o.lock === false ? 'pending' : 'adopted'}`
		).to.deep.equal(o.lock === false ? [false, true] : [true]);
	}
	const world: IRecheckWorld = {
		w,
		book,
		reads,
		splice,
		height,
		async recheck(i = w.B.side): Promise<void> {
			const { node } = i === w.B.side ? w.B : w.C;
			(
				node as unknown as { chainWatcher: { recheckAllWatches(): void } }
			).chainWatcher.recheckAllWatches();
			await w.settle();
		},
		async leaveChecking(i = w.B.side): Promise<void> {
			reads.hold(i);
			await world.recheck(i);
			expect(reads.waiting(i), 'the check waits on its read').to.equal(1);
		},
		block: (): Promise<void> => book.advanceTo(book.tip + 1)
	};
	return world;
}

/** 5a's forward world on the chain, its channel on an adopted splice: call inside `withPaymentsSwitch`. */
export async function recheckWorld(
	s: Scratch,
	label: string,
	o: Omit<IProfileForwardWorldOptions, 'generation'> & {
		generation?: 5 | 6;
	} = {},
	splice: ISpliceOptions = {}
): Promise<IRecheckWorld> {
	const reads = new SpliceReads();
	const { w, book } = await onChainWorld((beforeRestore) =>
		profileForwardWorld(s, {
			generation: 6,
			...o,
			beforeRestore: (node, i): void => {
				beforeRestore(node, i);
				reads.install(node, i);
			}
		})
	);
	return spliceForwardWorld(
		w,
		book,
		reads,
		(height): Promise<void> => w.pair.jump(height),
		label,
		splice
	);
}

/** What a side's channel holds, and whether a round runs. */
export function heldOn(
	w: IProfileForwardWorld,
	side: IProfileForwardWorld['B'] = w.B
): { htlcs: number; outbox: number; roundInProgress: boolean } {
	const view = channelViewOf(side.store, w.p.id);
	return {
		htlcs: view.htlcs.length,
		outbox: view.outbox,
		roundInProgress: view.roundInProgress
	};
}

/** What a world has recorded so far, to read what a case adds. */
export interface IMark {
	logs: number;
	asks: number;
	ends: number;
	failed: number;
	fulfilled: number;
	/** Messages of the pair's link. */
	sent: number;
	/** B's next round. */
	round: bigint;
	/** B's next HTLC id. */
	out: bigint;
}
export const mark = (w: IProfileForwardWorld): IMark => ({
	logs: w.logs.length,
	asks: w.asks.length,
	ends: w.ends.length,
	failed: w.lane.failed.length,
	fulfilled: w.lane.fulfilled.length,
	sent: w.p.link.sent.length,
	round: w.B.store.assetSpliceUpdateHead(w.p.id).nextNumber,
	out: w.nextId()
});

/** The payer A pays a new invoice of C over the lane F, naming `scid` at B (default B's alias): its id on F. */
export function payThrough(
	w: IProfileForwardWorld,
	o: { scid?: Buffer; outgoingCltv?: number } = {}
): bigint {
	const invoice = w.invoice();
	return w.lane.add({
		scid: o.scid ?? w.alias(),
		hash: invoice.paymentHash,
		secret: invoice.paymentSecret,
		outgoingCltv: o.outgoingCltv
	});
}

/** F's HTLC `id` is taken and waits: refused nowhere, asked once, linked, in B's outbox; no round, nothing sent to C. */
export function expectWaits(
	w: IProfileForwardWorld,
	from: IMark,
	id: bigint
): void {
	expect(reasonsSince(w, from.logs), 'nothing declined').to.deep.equal([]);
	expect(w.lane.failed.slice(from.failed), 'F not failed').to.deep.equal([]);
	expect(w.asks.length - from.asks, 'the host asked once').to.equal(1);
	expect(w.links(), 'linked').to.deep.equal([`offered-${from.out} <- F:${id}`]);
	expect(heldOn(w), "in B's outbox").to.deep.equal({
		htlcs: 1,
		outbox: 1,
		roundInProgress: false
	});
	expect(
		w.B.store.assetSpliceUpdateHead(w.p.id).nextNumber,
		'no round'
	).to.equal(from.round);
	expect(w.p.link.sent.length, 'nothing sent to C').to.equal(from.sent);
}

/** Each of F's `ids` was paid once, its two ends told once, and nothing is left at B or C. */
export function expectPaid(
	w: IProfileForwardWorld,
	from: IMark,
	ids: readonly bigint[]
): void {
	expect(
		w.lane.fulfilled.slice(from.fulfilled).map((x) => x.split(' ')[0]),
		'F fulfilled'
	).to.deep.equal(ids.map(String));
	expect(endsText(w, from.ends).sort(), 'each end told once').to.deep.equal(
		[
			...ids.map((): string => `incoming fulfilled ${hex8(w.lane.id)}`),
			...ids.map((): string => `outgoing fulfilled ${hex8(w.p.channelId)}`)
		].sort()
	);
	expect(w.links(), 'no link left').to.deep.equal([]);
	expect(w.rows(), 'no row left').to.deep.equal([]);
	for (const side of [w.B, w.C]) expect(heldOn(w, side)).to.deep.equal(QUIET);
}
