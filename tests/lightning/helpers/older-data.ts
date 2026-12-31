/**
 * A wallet file that was put back to an earlier day, as with the snapshot of a
 * disk or of a virtual machine, while its channel went on with the peer
 * (#2434). The very bytes go back into the same files, so that the store takes
 * them for its own.
 */
import { Transaction } from 'bitcoinjs-lib';
import { sha256 } from '../../../src/lightning/crypto/provider';
import { encodeChannelReestablishMessage } from '../../../src/lightning/message/channel-reestablish';
import { MessageType } from '../../../src/lightning/message/types';
import {
	PaymentDirection,
	PaymentStatus
} from '../../../src/lightning/node/payment-types';
import type { SqliteStorage } from '../../../src/lightning/storage/sqlite-storage';
import { keepFile, plainTypePair, type Scratch } from './channel-type-pairs';
import { assetRound, plainRounds } from './channel-type-record';
import { PAYMENTS, Watched } from './closed-channel';
import {
	assetAdds,
	assetClose,
	AT,
	bareHost,
	opened,
	pairOf,
	payoutHost,
	watched,
	type IAssetPayment
} from './closed-asset';
import { adoptBoth, lockRun, NEW_TYPE, type PairKind } from './conversion-lock';
import { updateRound, type IConversionPair } from './conversion-managers';
import { candidateTx } from './conversion-two-exits';
import {
	ExitWorld,
	idle,
	preimageOf,
	type IExitPair,
	type IExitWorldOptions,
	type IOpenPayment
} from './final-exit-world';

export interface IOlder {
	/** The rounds before the copy, and after it. */
	rounds: [before: number, after: number];
	payments?: readonly IOpenPayment[];
	/** Whether the copy has the payments (default true). */
	knows?: boolean;
	/** This side did not open the channel. */
	acceptor?: true;
	options?: Partial<IExitWorldOptions>;
	/** What else the copy has. */
	has?: (w: ExitWorld) => unknown;
	/** After the copy, before the later rounds. */
	between?: (w: ExitWorld) => unknown;
	/** With the older file back, before the node starts. */
	before?: (w: ExitWorld) => unknown;
	act?: (w: ExitWorld) => unknown;
	/** What a payer takes back, in sats, and the height from which it is his. */
	refund?: [height: number, sats: number];
}

/** One to take back, one to claim, and one of unknown preimage, which its payer takes back. */
export const PAID = {
	rounds: [1, 1] as [number, number],
	payments: PAYMENTS.map((p) => (p.received ? { ...p, held: true } : p)),
	before: (w: ExitWorld): void => w.release(0n, 1),
	refund: [250, 7_000] as [number, number]
};

const exitOf = (store: SqliteStorage, id: string): Transaction =>
	Transaction.fromBuffer(store.loadFinalFundingExits(id).slice(-1)[0].exit);

/** Name the commitments that both sides have now. */
const nameLatest = (w: ExitWorld): number =>
	w.known.push(
		['our latest commitment', exitOf(w.pair.stores[0], w.id)],
		["the peer's latest commitment", exitOf(w.pair.stores[1], w.id)]
	);

/** A plain pair, `acceptor` as this side where it is asked for. */
function plainPair(s: Scratch, acceptor?: true): IExitPair {
	const pair = plainTypePair(s, 0);
	if (!acceptor) return pair;
	const stores = [pair.stores[1], pair.stores[0]];
	return {
		id: pair.id,
		stores,
		sides: [pair.sides[1], pair.sides[0]],
		restart: (i) => (stores[i] = pair.restart(1 - i))
	};
}

/** A plain channel of a node whose file is older than its peer's, once `act` is done. */
export async function olderPlain(s: Scratch, o: IOlder): Promise<Watched> {
	const pair = plainPair(s, o.acceptor);
	const devices = pair.stores.map((store, i) => ({
		store,
		root: pair.sides[i].root
	}));
	const [before, after] = o.rounds;
	plainRounds(devices, pair.id, before);
	const { payments = [] } = o;
	let putBack = keepFile(pair.stores[0]);
	const w = new ExitWorld(pair, {
		rules: false,
		peerAway: true,
		payments,
		...o.options
	});
	s.closing((): void => w.stop());
	await o.has?.(w);
	if (o.knows !== false) putBack = keepFile(pair.stores[0]);
	await o.between?.(w);
	plainRounds(devices, pair.id, after, (r) => 400 + r);
	nameLatest(w);
	putBack(pair.stores[0]);
	pair.restart(0);
	w.known.push(['our old commitment', exitOf(w.store, w.id)]);
	await o.before?.(w);
	const x = new Watched(w, { sweepDestinationScript: w.fees.script }, [
		w.fees.script
	]);
	const { refund } = o;
	if (refund)
		x.gone = (): number => (w.chain.height >= refund[0] ? refund[1] : 0);
	await x.start();
	await o.act?.(w);
	await idle();
	x.take();
	return x;
}

/** The same of an asset channel, whose balance on this side is `bare` of units since the copy. */
export const olderAsset = (
	s: Scratch,
	o: {
		bare?: true;
		payments?: readonly IAssetPayment[];
		/** The copy has the payments. */
		known?: true;
		options?: Partial<IExitWorldOptions>;
		/** What else the copy has. */
		has?: (w: ExitWorld) => unknown;
		/** With the older file back, before the node starts. */
		back?: (w: ExitWorld) => unknown;
		act?: (w: ExitWorld) => unknown;
	}
): Promise<Watched> =>
	assetClose(s, {
		options: { peerAway: true, ...o.options },
		act: o.act,
		...(o.known && { payments: o.payments }),
		before: async (w) => {
			const { stores, sides } = w.pair;
			await o.has?.(w);
			const putBack = keepFile(stores[0]);
			const devices = stores.map((store, i) => ({
				store,
				root: sides[i].root
			}));
			const fee =
				(feeratePerKw: number) =>
				(): [{ kind: 'fee'; feeratePerKw: number }] => [
					{ kind: 'fee', feeratePerKw }
				];
			for (const change of [
				o.payments && !o.known ? assetAdds(o.payments) : fee(1600),
				fee(1700)
			])
				await assetRound(devices, w.id, change, 200, 1, o.bare && bareHost);
			nameLatest(w);
			putBack(stores[0]);
			w.pair.restart(0);
			w.known.push(['our old commitment', exitOf(w.store, w.id)]);
			await o.back?.(w);
		}
	});

/** The same of a channel that had switched from `from` to the other type before the copy. */
export async function olderSwitched(
	s: Scratch,
	from: PairKind,
	act: (w: ExitWorld) => unknown
): Promise<Watched> {
	const r = await lockRun(s, from);
	await adoptBoth(r);
	const now = Object.create(r.p, {
		kind: { value: NEW_TYPE[from] }
	}) as IConversionPair;
	await updateRound(now);
	const putBack = keepFile(r.p.stores[0]);
	await updateRound(now);
	const w = new ExitWorld(pairOf(r.p, 0), {
		rules: false,
		peerAway: true,
		at: AT
	});
	s.closing((): void => w.stop());
	nameLatest(w);
	putBack(w.pair.stores[0]);
	w.pair.restart(0);
	w.inBlock(candidateTx(r), AT.funded);
	return opened(watched(w, payoutHost()), act);
}

const HASH = sha256(preimageOf(0));

/** The first of the payments is one that the node sent for itself, up to `ceiling` if it has one. */
export function pays({ store, id }: ExitWorld, ceiling?: number): void {
	const hex = HASH.toString('hex');
	store.savePayment(hex, {
		paymentHash: HASH,
		amountMsat: BigInt(PAYMENTS[0].sat) * 1000n,
		status: PaymentStatus.PENDING,
		direction: PaymentDirection.OUTGOING,
		createdAt: 1,
		...(ceiling !== undefined && { maxCltvExpiryHeight: ceiling })
	});
	store.saveHtlcPaymentMapping(`${id}:offered-0`, hex);
}

/** The first of the payments goes on what the node received with the first from the peer. */
export const forwards = ({ store, id }: ExitWorld): void =>
	store.saveForwardedHtlc(`${id}:offered-0`, Buffer.from(id, 'hex'), 0n);

/** The peer connects and says how far it is. */
export async function meet({ started, pair, id }: ExitWorld): Promise<void> {
	const manager = started!.node.getChannelManager();
	const [, peers] = pair.stores;
	const [, { root, binding }] = pair.sides;
	(manager as unknown as { peerManager: object }).peerManager = {
		sendToPeer: () => undefined,
		getPeer: () => undefined,
		disconnectPeer: () => undefined,
		recyclePeer: () => undefined
	};
	manager.handlePeerReconnected(binding.nodeId);
	await idle();
	manager.handleMessage(
		binding.nodeId,
		MessageType.CHANNEL_REESTABLISH,
		encodeChannelReestablishMessage(
			peers.loadFinalUpdateStatus(id)
				? peers.finalUpdateReestablish(id, root)
				: peers.assetSpliceReconnect(id, root, true)
		)
	);
	await idle();
}
