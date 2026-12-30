/**
 * Issue #2404: a forward out over the private splice profile while the
 * forwarder's chain server is away, and the one header that ends it.
 *
 * `outageWorld` puts the payment in on each kind of incoming channel that
 * B's scans judge: an asset channel of the overlay and a bitcoin channel
 * (the mixed world, from E, out to C), and a channel of the profile (the
 * across world, from C, out to D). Each header reaches B through its chain
 * watcher and is then given again at the same height, as a resubscription
 * does.
 *
 * An add waits, never offered, behind a round of B that carries another
 * payment (`openRound`), and is stopped at any message of its own round
 * with `stopAnswers`. Texts are literals in the tests.
 */
import { expect } from 'chai';
import { Transaction } from 'bitcoinjs-lib';
import {
	ChannelState,
	type IHtlcEntry
} from '../../../src/lightning/channel/types';
import { createFundingScript } from '../../../src/lightning/script/funding';
import type { Scratch } from './channel-type-pairs';
import {
	settleOnce,
	type IWireMessage,
	type PeerLink
} from './conversion-managers';
import { chainOf, onChainWorld, type ChainBook } from './asset-payments-chain';
import type { IProfileForwardWorld } from './asset-payments-forward';
import { acrossWorld, hex8 } from './asset-payments-forward-across';
import { mixedWorld, type IMixedWorld } from './asset-payments-mixed';
import { closesOf, outboxOf, pendingOf } from './asset-payments-outbox';
import { payThrough } from './asset-payments-recheck';
import { preimageOf } from './asset-payments-round';

/** The channel a payment comes in on at the forwarder B. */
export type Incoming = 'asset' | 'bitcoin' | 'profile';
/** Blocks before the incoming expiry at which B judges a forward first. */
export const MARGIN: Record<Incoming, number> = {
	asset: 18,
	bitcoin: 12,
	profile: 18
};
/** The incoming HTLC's expiry when it is sent, over the tip. */
export const INCOMING = 184;
/** The outgoing expiry is 40 blocks below; the pass closes an add with 24 left. */
export const PASS = 40 + 24;

/** B's hook for its fault on the way to disk: what of the journal it refuses. */
export interface IRefusal {
	/** How many appends were refused. */
	refused: number;
	lift(): void;
}

export interface IOutageWorld {
	kind: Incoming;
	w: IProfileForwardWorld;
	book: ChainBook;
	/** B's outgoing channel: its id, its link, the payee's side of the link. */
	out: { id: string; channelId: Buffer; link: PeerLink; payee: 0 | 1 };
	/** The channel the payment comes in on. */
	incoming: Buffer;
	/** The payer pays through B: its HTLC's expiry at B, once all settled. */
	pay(): Promise<number>;
	/** Whether B took the incoming channel to the chain. */
	closed(): boolean;
	/** How the payer's last payment stands. */
	payer(): 'pending' | 'failed' | 'paid';
	/** One header, heard by every node. */
	hear(height: number): Promise<void>;
	away(who: 'payer' | 'payee'): void;
	back(who: 'payer' | 'payee'): Promise<void>;
	/**
	 * B's process ends at once. The next one hears `height` as its first
	 * header (default: the tip as it is), and its peers are back unless
	 * `alone`.
	 */
	crash(o?: { height?: number; alone?: boolean }): Promise<void>;
	settle(): Promise<void>;
	close(): void;
}

/** E's bitcoin channel to B, its funding on the scripted chain. */
async function bitcoinChannel(m: IMixedWorld): Promise<Buffer> {
	const { w, e, book } = m;
	const sats = 1_000_000;
	// The host's provider funds no bitcoin channel: the test builds it below.
	const own = e.node as unknown as { fundingProvider: unknown };
	const provider = own.fundingProvider;
	own.fundingProvider = null;
	const channel = e.node.openChannel(w.B.node.getNodeId(), BigInt(sats));
	await m.settle(2);
	own.fundingProvider = provider;
	const state = channel.getFullState();
	const tx = new Transaction();
	tx.version = 2;
	tx.addInput(Buffer.alloc(32, 0xb1), 0);
	tx.setWitness(0, [Buffer.alloc(64, 7)]);
	tx.addOutput(
		createFundingScript(
			state.localBasepoints.fundingPubkey,
			state.remoteBasepoints!.fundingPubkey
		).p2wshOutput,
		sats
	);
	const id = e.node.createFunding(
		channel,
		tx.getHash(),
		0,
		Buffer.alloc(64, 1)
	)!;
	await m.settle(2);
	const seeds = book as unknown as {
		seedAt(c: unknown, t: Transaction, h: number): void;
		chains: Map<string, unknown>;
	};
	for (const c of seeds.chains.values()) seeds.seedAt(c, tx, book.tip - 6);
	book.confirmed.push({ tx, height: book.tip - 6 });
	e.node.handleFundingConfirmed(id);
	w.B.node.handleFundingConfirmed(id);
	await m.settle(2);
	for (const node of [e.node, w.B.node])
		expect(
			node.getChannelManager().getChannel(id)?.getFullState().state,
			'the bitcoin channel'
		).to.equal(ChannelState.NORMAL);
	return id;
}

/** The mixed world, E paying C through B over its asset or its bitcoin channel. */
async function fromE(
	s: Scratch,
	kind: 'asset' | 'bitcoin'
): Promise<IOutageWorld> {
	const m = await mixedWorld(s, { generation: 6 });
	const { w, book, e } = m;
	const incoming = kind === 'asset' ? m.overlayId : await bitcoinChannel(m);
	let hash: Buffer | undefined;
	const jump = (w as unknown as { jump(height: number): Promise<void> }).jump;
	const held = (): IHtlcEntry[] => [
		...w.B.manager.getChannel(incoming)!.getFullState().htlcs.values()
	];
	return {
		kind,
		w,
		book,
		out: {
			id: w.p.id,
			channelId: w.p.channelId,
			link: w.p.link,
			payee: w.C.side
		},
		incoming,
		async pay(): Promise<number> {
			const before = held().length;
			if (kind === 'asset') {
				const sent = m.eSend({ hold: true });
				expect(sent.threw).to.equal(undefined);
				hash = sent.hash;
			} else {
				const invoice = w.invoice({ hold: true });
				hash = invoice.paymentHash;
				e.node.sendPaymentToRoute(
					{
						hops: [
							{
								pubkey: Buffer.from(w.B.node.getNodeId(), 'hex'),
								shortChannelId: e.node
									.getChannelManager()
									.getChannel(incoming)!
									.getFullState().remoteScidAlias!,
								amountToForwardMsat: 6_000n,
								outgoingCltvValue: INCOMING
							},
							{
								pubkey: Buffer.from(w.p.nodeIds[w.C.side], 'hex'),
								shortChannelId: w.alias(),
								amountToForwardMsat: 5_000n,
								outgoingCltvValue: INCOMING - 40
							}
						]
					} as never,
					hash,
					INCOMING - 40,
					invoice.paymentSecret
				);
			}
			await m.settle(3);
			expect(held().length - before, "the payer's HTLC at B").to.equal(1);
			return held().at(-1)!.cltvExpiry;
		},
		closed: (): boolean =>
			w.B.manager.getChannel(incoming)!.getFullState().state ===
			ChannelState.FORCE_CLOSED,
		payer: (): 'pending' | 'failed' | 'paid' => {
			const status = m.ePayment(hash!);
			return status === 'FAILED'
				? 'failed'
				: status === 'COMPLETED'
				? 'paid'
				: 'pending';
		},
		async hear(height: number): Promise<void> {
			await book.advanceTo(height);
			await m.settle(2);
		},
		away: (who): void => (who === 'payer' ? m.dropE() : w.cut()),
		back: (who): Promise<void> =>
			who === 'payer' ? m.reconnectE() : w.reconnect(),
		async crash(o = {}): Promise<void> {
			m.dropE();
			unheard(book, o.height);
			await w.crash({ connect: false, block: false });
			await jump(book.tip);
			if (o.alone) return;
			await w.reconnect();
			await m.reconnectE();
		},
		settle: (): Promise<void> => m.settle(3),
		close: (): void => m.close()
	};
}

/** The across world, C paying D through B. */
async function fromC(s: Scratch): Promise<IOutageWorld> {
	const { w, book } = await onChainWorld((beforeRestore) =>
		acrossWorld(s, { generation: 6, beforeRestore })
	);
	let id: bigint | undefined;
	return {
		kind: 'profile',
		w,
		book,
		out: {
			id: w.second.id,
			channelId: w.second.channelId,
			link: w.second.p.link,
			payee: 1
		},
		incoming: w.p.channelId,
		async pay(): Promise<number> {
			const added = w.cAdd({
				scid: w.second.alias(),
				preimage: preimageOf(0x5c)
			});
			expect(added.ok).to.equal(true);
			id = added.id;
			await w.settle();
			return added.cltv;
		},
		closed: (): boolean =>
			!!w.B.store.loadFinalDaemonOpening(w.p.id)?.exitToBroadcast,
		payer: (): 'pending' | 'failed' | 'paid' =>
			w.cFailed.some((x): boolean => x.startsWith(`${id} `))
				? 'failed'
				: w.cFulfilled.some((x): boolean => x.startsWith(`${id} `))
				? 'paid'
				: 'pending',
		async hear(height: number): Promise<void> {
			await book.advanceTo(height);
			await w.settle();
		},
		away: (who): void => (who === 'payer' ? w.cut() : w.second.cut()),
		back: (who): Promise<void> =>
			who === 'payer' ? w.reconnect() : w.second.reconnect(),
		async crash(o = {}): Promise<void> {
			unheard(book, o.height);
			await w.crash({ connect: false, block: false });
			await w.jump(book.tip);
			if (o.alone) return;
			await w.second.reconnect();
			await w.reconnect();
		},
		settle: (): Promise<void> => w.settle(),
		close: (): void => w.close()
	};
}

/** The chain at `height`, with no node told: the next process of B is. */
function unheard(book: ChainBook, height = book.tip): void {
	for (const chain of book.chains.values()) chain.height = height;
	book.tip = height;
}

/** B alone hears every header below `height`, one at a time, `each` after it; then every node hears `height`. */
export async function hearEach(
	o: IOutageWorld,
	height: number,
	each?: (height: number) => void
): Promise<void> {
	const chain = chainOf(o.w.B.node);
	for (let h = o.book.tip + 1; h < height; h++) {
		chain.height = h - 1;
		chain.mine();
		for (let k = 0; k < 6; k++) await settleOnce();
		each?.(h);
	}
	await o.hear(height);
}

/** Call inside `withPaymentsSwitch`, `withAssetForwards` and `withAssetOpens`. */
export const outageWorld = (
	s: Scratch,
	kind: Incoming
): Promise<IOutageWorld> => (kind === 'profile' ? fromC(s) : fromE(s, kind));

/**
 * From now on the payee's messages stop after `n` more (default none). The
 * answer is how many were let through.
 */
export function stopAnswers(o: IOutageWorld, n = 0): () => number {
	let seen = 0;
	o.out.link.hold(
		(x: IWireMessage): boolean => x.from === o.out.payee && ++seen > n
	);
	return (): number => Math.min(seen, n);
}

/**
 * Another payment of the lane F leaves in B's round, which the payee does
 * not answer: what comes next waits in the outbox, never offered. F is a
 * stand-in that no scan of B judges.
 */
export async function openRound(o: IOutageWorld): Promise<void> {
	stopAnswers(o);
	payThrough(o.w, { scid: aliasOf(o) });
	await o.settle();
	expect(roundsWith(o, 0n), "F's add is in B's round").to.equal(1);
	expect(pendingOf(o.w.B.store, o.out.id)).to.deep.equal(['add 0']);
}

/** B's alias of the outgoing channel. */
const aliasOf = (o: IOutageWorld): Buffer =>
	(
		o.w.B.manager as unknown as {
			finalAliases(id: Buffer): { local?: Buffer }[];
		}
	).finalAliases(o.out.channelId)[0].local!;

/** B's round records of the outgoing channel. */
export const roundRecords = (
	o: IOutageWorld
): { origin: boolean; bytes: string }[] =>
	o.w.B.store
		.readAssetSpliceJournal<{ kind: string; origin: boolean; bytes: string }>(
			o.out.id
		)
		.records.filter((r): boolean => r.kind === 'asset-update-peer');

/** How many of B's rounds on the outgoing channel carried its add `id`. */
export function roundsWith(o: IOutageWorld, id: bigint): number {
	const { readAssetUpdateIntent } =
		// eslint-disable-next-line @typescript-eslint/no-require-imports
		require('../../../src/lightning/channel/asset-splice-update-intent') as typeof import('../../../src/lightning/channel/asset-splice-update-intent');
	const { isInitiator } = o.w.B.store.loadFinalOpening(o.out.id)!;
	return roundRecords(o).filter((r): boolean =>
		readAssetUpdateIntent(
			o.out.id,
			isInitiator,
			Buffer.from(r.bytes, 'hex')
		).changes.some(
			(c): boolean =>
				c.kind === 'add' && c.htlc.offeredBy === 'local' && c.htlc.id === id
		)
	).length;
}

/** B's outbox holds its add `id`, in no round yet. */
export function expectNeverOffered(o: IOutageWorld, id: bigint): void {
	expect(
		outboxOf(o.w.B.store, o.out.id).adds.map((e): string =>
			e.change.kind === 'add' ? String(e.change.htlc.id) : e.change.kind
		),
		'pending'
	).to.include(String(id));
	expect(roundsWith(o, id), 'in no round').to.equal(0);
}

/** B's closes for a forward whose outgoing leg it read as unresolved. */
export const forwardCloses = (o: IOutageWorld): string[] =>
	o.w.pair.nodeErrors[o.w.B.side].filter((x): boolean =>
		x.includes('force-closing inbound to resolve on-chain')
	);

/** The ends B's host was told of its add on the outgoing channel and of the payer's HTLC, sorted. */
export const endsOf = (o: IOutageWorld): string[] =>
	o.w.ends
		.filter((e): boolean =>
			[o.out.channelId, o.incoming].some(
				(id): boolean =>
					Buffer.isBuffer(e.channelId) && (e.channelId as Buffer).equals(id)
			)
		)
		.map(
			(e): string =>
				`${String(e.leg)} ${String(e.outcome)} ${hex8(e.channelId as Buffer)}`
		)
		.sort();

/** B's never-offered closes on the outgoing channel, as "<cause> <ids>". */
export const neverOffered = (o: IOutageWorld): string[] =>
	closesOf(o.w.B.store, o.out.id).map(
		(c): string => `${c.cause} ${c.ids.join(',')}`
	);

/** While not lifted, B's journal refuses the never-offered close on the outgoing channel. */
export function refuseCloses(o: IOutageWorld): IRefusal {
	const store = o.w.B.store as unknown as Record<
		string,
		(...a: unknown[]) => unknown
	>;
	const append = store.appendAssetSpliceEvent.bind(o.w.B.store);
	const state: IRefusal = {
		refused: 0,
		lift(): void {
			delete store.appendAssetSpliceEvent;
		}
	};
	store.appendAssetSpliceEvent = (...a: unknown[]): unknown => {
		if (
			a[0] === o.out.id &&
			(a[2] as { kind?: string }).kind === 'asset-update-closed'
		) {
			state.refused++;
			throw new Error('test: the store refuses');
		}
		return append(...a);
	};
	return state;
}
