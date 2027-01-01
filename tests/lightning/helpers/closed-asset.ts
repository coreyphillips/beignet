/**
 * Closed asset channels, and channels that closed in the middle of a switch,
 * for the tests of what the daemon says of them. The wallet host pays units out
 * to a script of its own, which is not the wallet's.
 */
import { Transaction } from 'bitcoinjs-lib';
import type { IAuxiliaryDualFunding } from '../../../src/lightning/channel/asset-opening-provider';
import type {
	AssetUpdateChange,
	IAssetSpliceUpdateHost
} from '../../../src/lightning/channel/asset-splice-update-provider';
import { sha256 } from '../../../src/lightning/crypto/provider';
import {
	PaymentDirection,
	PaymentStatus
} from '../../../src/lightning/node/payment-types';
import type { INodeConfig } from '../../../src/lightning/node/types';
import { channelTypeRecordsOf } from '../../../src/lightning/storage/final-channel-type';
import { SqliteStorage } from '../../../src/lightning/storage/sqlite-storage';
import { HOST_OUTPUT } from './asset-payments-sponsor';
import { completeRecoveryHost } from './asset-conversion-node';
import { CloseHostStub } from './asset-close-host';
import { closed, run, SCRIPTS, start, type Kind } from './asset-close-run';
import { assetUpdateTestHost } from './asset-splice-update';
import { referenceProvider } from './auxiliary-pair';
import { assetTypePair, type Scratch } from './channel-type-pairs';
import { assetRound, HTLC_ASSET_ID } from './channel-type-record';
import { Watched } from './closed-channel';
import { PAIR_HEIGHT, type IConversionPair } from './conversion-managers';
import {
	candidateTx,
	exitOn,
	parentTx,
	releasedPair,
	settleLong
} from './conversion-two-exits';
import {
	ExitWorld,
	idle,
	preimageOf,
	type IExitPair,
	type IExitWorldOptions
} from './final-exit-world';

export interface IPayoutHost extends IAuxiliaryDualFunding {
	/** While set, it does not take a payout or a close in. */
	busy?: true;
}

/** A wallet host that pays every output with units out, and takes the payout in. */
export function payoutHost(): IPayoutHost {
	const take = async (): Promise<void> => {
		if (host.busy) throw new Error('test: the host is busy');
	};
	const host: IPayoutHost = {
		...completeRecoveryHost(),
		...new CloseHostStub(0),
		assetSplicePaymentsVersion: 1,
		checkAssetUpdate: () => undefined,
		confirmFunding: async () => undefined,
		outputRecoveryReceipt: () => Buffer.of(1),
		restoreOutputReceipt: take,
		confirmClose: take,
		recoverOutput: async (ctx) => {
			const tx = new Transaction();
			tx.version = 2;
			tx.addInput(ctx.parent.getHash(), ctx.outputIndex, ctx.delay);
			tx.addOutput(HOST_OUTPUT, ctx.parent.outs[ctx.outputIndex].value - 400);
			tx.setWitness(0, ctx.signSweep(tx, [ctx.parent]));
			return tx;
		},
		recoverHtlc: async (ctx) => {
			const tx = ctx.transaction.clone();
			if (ctx.kind.startsWith('htlc_second_level_')) return tx;
			tx.outs[0].script = HOST_OUTPUT;
			tx.setWitness(0, ctx.signSweep(tx));
			return tx;
		}
	};
	return host;
}

const extraOf = (w: ExitWorld, host: IPayoutHost): Partial<INodeConfig> => ({
	sweepDestinationScript: w.fees.script,
	auxiliaryChannels: {
		provider: referenceProvider(),
		resolveIncoming: () => undefined,
		dualFunding: host
	}
});

/** What an application sees of `w`, over a wallet that `host` belongs to. */
export function watched(
	w: ExitWorld,
	host: IPayoutHost,
	scripts: readonly Buffer[] = []
): Watched {
	const x = new Watched(w, extraOf(w, host), [w.fees.script, ...scripts]);
	const out = (tx: Transaction): number =>
		tx.outs
			.filter(({ script }) => script.equals(HOST_OUTPUT))
			.reduce((sum, { value }) => sum + value, 0);
	const into = (tx: Transaction): number =>
		tx.ins.reduce((sum, { hash, index }) => {
			const from = Buffer.from(hash).reverse().toString('hex');
			return sum + w.chain.transaction(from)!.outs[index].value;
		}, 0);
	// A payout in a block is the host's once it takes it in. The wallet knows the
	// fee of one that it gave a coin to.
	x.gone = (): number =>
		host.busy
			? 0
			: [...w.chain.confirmed].reduce(
					(sum, [txid, { tx }]) =>
						!out(tx)
							? sum
							: sum + (x.wallet.transactions[txid] ? out(tx) : into(tx)),
					0
			  );
	return x;
}

/** A payment of an asset channel: this side sends it, or receives it. */
export interface IAssetPayment {
	n: number;
	received?: true;
	/** This side does not have the preimage of what it receives. */
	held?: true;
	sat: number;
	/** 0 for one in bitcoin alone. */
	units: bigint;
	expiry: number;
}

/** The round that adds `payments`, as each side has it. */
export function assetAdds(
	payments: readonly IAssetPayment[]
): (i: number) => AssetUpdateChange[] {
	const next = [0n, 0n];
	const ids = payments.map(({ received }) => next[received ? 1 : 0]++);
	return (i) =>
		payments.map(({ n, received, sat, units, expiry }, at) => ({
			kind: 'add',
			htlc: {
				offeredBy: !!received === !!i ? 'local' : 'peer',
				id: ids[at],
				amountMsat: BigInt(sat) * 1000n,
				cltvExpiry: expiry,
				paymentHash: sha256(preimageOf(n)),
				allocations: units ? [{ assetId: HTLC_ASSET_ID, units }] : []
			}
		}));
}

/** The host of a round that leaves this side's balance in bitcoin alone. */
export function bareHost(i: number): IAssetSpliceUpdateHost {
	const host = assetUpdateTestHost(i, [], 1);
	return {
		...host,
		verifyAssetUpdateViews: async (...round) =>
			(await host.verifyAssetUpdateViews(...round)).map((member) => ({
				...member,
				local: {
					...member.local,
					[i ? 'toRemote' : 'toLocal']: undefined
				},
				remote: {
					...member.remote,
					[i ? 'toLocal' : 'toRemote']: undefined
				}
			}))
	};
}

export interface IAssetClose {
	options?: Partial<IExitWorldOptions>;
	payments?: readonly IAssetPayment[];
	/** Its payments have all of this side's units. */
	bare?: true;
	host?: IPayoutHost;
	/** Before the node starts. */
	before?: (w: ExitWorld) => unknown;
	act?: (w: ExitWorld) => unknown;
	/** What a payer takes back, in sats, and the height from which it is his. */
	refund?: [height: number, sats: number];
	/** A round after the one with the payments, so that they are in an old state. */
	later?: true;
}

/** An asset channel and what its owner sees, once `act` is done. */
export async function assetClose(
	s: Scratch,
	{ options, payments, bare, host, before, act, refund, later }: IAssetClose
): Promise<Watched> {
	const tp = await assetTypePair(s, 1, 6);
	const stores = tp.devices.map(({ store }) => store);
	const pair: IExitPair = {
		id: tp.id,
		stores,
		sides: tp.p.f.devices.map(({ party }) => party),
		restart: (i) => (stores[i] = tp.restart(i))
	};
	const states = (): Transaction =>
		Transaction.fromBuffer(stores[1].loadFinalFundingExits(tp.id)[0].exit);
	if (payments)
		await assetRound(
			tp.devices,
			tp.id,
			assetAdds(payments),
			200,
			1,
			bare && bareHost
		);
	const old = states();
	if (later)
		await assetRound(
			tp.devices,
			tp.id,
			() => [{ kind: 'fee', feeratePerKw: 1500 }],
			200
		);
	// This side has settled what it has the preimage of, and the peer has not
	// answered.
	let id = 0;
	for (const { n, received, held, sat } of payments ?? []) {
		if (!received) continue;
		const settled = `${tp.id}:${id++}`;
		const paymentHash = sha256(preimageOf(n));
		if (!held)
			stores[0].savePayment(paymentHash.toString('hex'), {
				paymentHash,
				preimage: preimageOf(n),
				amountMsat: BigInt(sat) * 1000n,
				status: PaymentStatus.COMPLETED,
				direction: PaymentDirection.INCOMING,
				settledHtlcs: [settled],
				createdAt: 1,
				completedAt: 1
			});
	}
	const w = new ExitWorld(pair, { rules: false, ...options });
	s.closing((): void => w.stop());
	w.known.push(["the peer's old state", old]);
	await before?.(w);
	const x = watched(w, host ?? payoutHost());
	const { gone } = x;
	if (refund)
		x.gone = (): number =>
			gone() + (w.chain.height >= refund[0] ? refund[1] : 0);
	return opened(x, act);
}

export async function opened(
	x: Watched,
	act: ((w: ExitWorld) => unknown) | undefined
): Promise<Watched> {
	await x.start();
	await act?.(x.w);
	await idle();
	x.take();
	return x;
}

/** The wallets of a pair whose managers are done, as an `ExitWorld` takes them, `first` as this side's. */
export function pairOf(p: IConversionPair, first: 0 | 1): IExitPair {
	const order = first ? [1, 0] : [0, 1];
	for (const m of p.managers) m.removeAllListeners();
	const stores = order.map((i) => p.stores[i]);
	return {
		id: p.id,
		stores,
		sides: order.map((i) => ({
			root: p.roots[i],
			binding: p.bindings![i]
		})) as unknown as IExitPair['sides'],
		restart: (): SqliteStorage => {
			const { name } = (stores[0] as unknown as { db: { name: string } }).db;
			stores[0].close();
			return (stores[0] = SqliteStorage.openFinalWallet(
				name,
				p.bindings![first]
			));
		}
	};
}

export const AT = { funded: PAIR_HEIGHT - 50, start: PAIR_HEIGHT };

/**
 * A channel of `from` that closes in the middle of its switch to the other
 * type: on its old funding, or on the switch's once a block has that.
 */
export async function switchClose(
	s: Scratch,
	o: {
		from: 'plain' | 'asset';
		on: 'parent' | 'candidate';
		side: 0 | 1;
		options?: Partial<IExitWorldOptions>;
		host?: IPayoutHost;
		/** Before the node starts. */
		before?: (w: ExitWorld) => unknown;
		act?: (w: ExitWorld) => unknown;
	}
): Promise<Watched> {
	const x = await releasedPair(s, o.from);
	const other = o.side ? 0 : 1;
	const funding = o.on === 'candidate' ? x.cand : x.parent;
	const [ours, peers] = [o.side, other].map((i) =>
		Transaction.fromBuffer(exitOn(x, i as 0 | 1, funding))
	);
	const [candidate, parent] = [candidateTx(x), parentTx(x, o.side)];
	const w = new ExitWorld(pairOf(x.p, o.side), {
		rules: false,
		at: AT,
		...o.options
	});
	s.closing((): void => w.stop());
	if (parent.getId() !== w.funding.getId()) w.inBlock(parent, AT.funded);
	w.known.push(
		['the switch', candidate],
		['our exit', ours],
		["the peer's exit", peers]
	);
	if (o.on === 'candidate') w.inBlock(candidate, AT.start - 1);
	await o.before?.(w);
	return opened(watched(w, o.host ?? payoutHost()), o.act);
}

/** An asset channel that both sides closed, before a server has the close. */
export async function agreedAssetClose(
	s: Scratch,
	o: {
		kind?: Kind;
		side: 0 | 1;
		options?: Partial<IExitWorldOptions>;
		host?: IPayoutHost;
		/** It pays an address that is not the wallet's. */
		foreign?: true;
		/** Before the node starts. */
		before?: (w: ExitWorld) => unknown;
		act?: (w: ExitWorld) => unknown;
	}
): Promise<Watched> {
	const r = await run(s, o.kind ?? 6);
	start(r, r.O);
	await settleLong(r.p);
	const close = closed(r);
	const w = new ExitWorld(pairOf(r.p, o.side), {
		rules: false,
		at: AT,
		...o.options
	});
	s.closing((): void => w.stop());
	w.known.push(['the close', close]);
	const record = channelTypeRecordsOf(w.store, w.id).at(-1);
	if (record)
		w.inBlock(Transaction.fromHex(record.funding.fundingTxHex), AT.funded);
	await o.before?.(w);
	const host = o.host ?? payoutHost();
	const x = watched(w, host, o.foreign ? [] : [SCRIPTS[o.side]]);
	// Each side's units are at the smallest output, and the host is told of the
	// close once it is 6 deep.
	x.gone = (): number => {
		const at = w.chain.confirmed.get(close.getId())?.height;
		return at && w.chain.height >= at + 6 && !host.busy ? 330 : 0;
	};
	return opened(x, o.act);
}
