/**
 * A wallet that pays itself: an existing one, upgraded, with its ordinary
 * channel and two asset channels to the same peer, whose host sells on the
 * way. Both are live nodes over files of their own, and every channel is real
 * on both sides.
 */
import { mnemonicToSeedSync } from 'bip39';
import { Transaction } from 'bitcoinjs-lib';
import type { IAuxiliaryDualFunding } from '../../../src/lightning/channel/asset-opening-provider';
import type { LightningNode } from '../../../src/lightning/node/lightning-node';
import type {
	IPaymentInfo,
	ISendToRouteOptions
} from '../../../src/lightning/node/types';
import type { Scratch } from './channel-type-pairs';
import { completeRecoveryHost } from './asset-conversion-node';
import { paymentsHost } from './asset-payments-round';
import {
	setupAssetSpliceProofs,
	type AssetSpliceDevice
} from './asset-splice-proof-release';
import {
	existingNodes,
	type IExistingNodes,
	type IExistingWallet
} from './existing-wallet';
import { boundParticipant } from './final-opening-signing';

/** What W holds: bitcoin in the ordinary channel, and an asset in each of two. */
export type Kind = 'bitcoin' | 'gold' | 'silver';
export const ASSETS = { gold: 'a1'.repeat(32), silver: 'b2'.repeat(32) };
/** The short channel id of each asset's quote, which P's host sells by. */
export const QUOTES = {
	gold: Buffer.alloc(8, 0x91),
	silver: Buffer.alloc(8, 0x92)
};
/** What an asset HTLC carries: this much bitcoin, and these units. */
export const CARRIER = 1_000_000n;
export const UNITS = 7n;
/** What the payment is worth, and what the peer keeps of it. */
export const AMOUNT = 5_000_000n;
export const FEE = 1_005n;
/** The relative expiry of the last hop. */
const DELTA = 144;

/** The events that a payment can end with. */
const ENDS = [
	'payment:received',
	'payment:sent',
	'payment:failed',
	'payment:itself',
	'invoice:settled'
] as const;

export interface IItselfWorld extends IExistingNodes {
	/** The channels' ids. */
	ids: Record<Kind, string>;
	/** W's node, and P's. */
	readonly W: LightningNode;
	readonly P: LightningNode;
	/** The events of W that ended a payment, over all its starts. */
	ends: [string, string][];
	/** P's host sells nothing while this is set. */
	sellsNothing: boolean;
	/** P keeps what comes to it, until the function that this returns is called. */
	hold(): () => void;
	/** What W's host says that an asset HTLC is worth. */
	worth: (told: bigint) => unknown;
	/** W makes an invoice for what it wants and pays it with what it has. Returns the hash. */
	swap(from: Kind, to: Kind, o?: ISwapOptions): Buffer;
	/** What W has in each channel, in millisatoshi: bitcoin, gold, silver. */
	has(): bigint[];
	/** Every channel says the same on both sides, and holds no HTLC. */
	settled(): void;
}
export interface ISwapOptions {
	invoice?: Partial<Parameters<LightningNode['createInvoice']>[0]>;
	/** This invoice, in place of a new one. */
	of?: Invoice;
	/** In place of `toItself: true`. */
	options?: Record<string, unknown>;
	/** Called with the invoice before anything is sent. */
	told?: (invoice: Invoice) => void;
	/** Changes the route, or what the payment declares. */
	change?: (route: Route, sent: { total: bigint }) => void;
}
type Route = Parameters<LightningNode['sendPaymentToRoute']>[0];
export type Invoice = Pick<
	ReturnType<LightningNode['createInvoice']>,
	'paymentHash' | 'paymentSecret'
>;

/** A wallet as a side of an asset opening that goes into its store. */
function deviceOf(
	wallet: IExistingWallet,
	keyIndex: number
): AssetSpliceDevice {
	return {
		party: boundParticipant(wallet.root, keyIndex, wallet.binding),
		seed: mnemonicToSeedSync(wallet.mnemonic),
		mnemonic: wallet.mnemonic,
		file: wallet.file,
		store: wallet.store
	};
}

/** An asset channel between the two wallets, ready in both stores. */
function openAsset(
	s: Scratch,
	wallets: readonly IExistingWallet[]
): { id: string; funding: Transaction } {
	const [left, right] = wallets.map((wallet) => {
		// The one that the setup allocates next.
		const keyIndex = wallet.store.allocateFinalChannelKeyIndex(1) + 1;
		return { device: deviceOf(wallet, keyIndex), keyIndex };
	});
	const f = setupAssetSpliceProofs(s.dir(), undefined, 6, left, right);
	f.fundOpening();
	const ready = f.devices.map((d) =>
		d.store.finalOpeningChannelReady(f.id, d.party.root)
	);
	f.devices.forEach((d, i) =>
		d.store.rememberFinalPeerChannelReady(f.id, ready[1 - i])
	);
	return {
		id: f.id,
		funding: Transaction.fromHex(
			wallets[0].store.loadFinalOpening(f.id)!.fundingTxHex
		)
	};
}

/** What the host of an asset channel signs with in these tests. */
const hostOf = (i: 0 | 1): IAuxiliaryDualFunding =>
	({
		...completeRecoveryHost(),
		confirmFunding: async (): Promise<void> => undefined,
		retractFunding: async (): Promise<void> => undefined,
		...paymentsHost(i, { expectedMembers: 1 }),
		retainAssetUpdatePeerViews: async (): Promise<void> => undefined
	}) as unknown as IAuxiliaryDualFunding;

export async function itselfWorld(s: Scratch): Promise<IItselfWorld> {
	const feeOf = (msat: bigint): bigint => 1000n + msat / 1_000_000n;
	const sell = (r: {
		shortChannelId: Buffer;
		amountToForwardMsat: bigint;
		incoming: { auxiliaryChannel?: boolean };
	}): unknown => {
		if (w.sellsNothing) throw new Error('Nothing is for sale');
		const wanted = (['gold', 'silver'] as const).find((kind) =>
			QUOTES[kind].equals(r.shortChannelId)
		);
		return {
			...(r.incoming.auxiliaryChannel && {
				incomingValueMsat: r.amountToForwardMsat + feeOf(r.amountToForwardMsat)
			}),
			...(wanted && {
				outgoingChannel: {
					channelId: Buffer.from(w.ids[wanted], 'hex'),
					peerPubkey: w.W.getNodeId()
				},
				outgoingHtlc: {
					customRecords: new Map(),
					wireAmountMsat: CARRIER,
					allocations: [{ assetId: ASSETS[wanted], units: UNITS }]
				}
			})
		};
	};
	const live = await existingNodes(s, {
		sides: [
			{
				host: hostOf(0),
				auxiliary: {
					sendInParts: true,
					receiveInParts: true,
					valueIncomingHtlc: (c: {
						hopPayload: { amountToForwardMsat: bigint };
					}): unknown => w.worth(c.hopPayload.amountToForwardMsat),
					onHtlcResolved: (): void => undefined
				}
			},
			{
				host: hostOf(1),
				auxiliary: {
					valueIncomingHtlc: (): void => undefined,
					prepareForward: sell,
					onForwardLegResolved: (): void => undefined
				}
			}
		]
	});
	live.pay(0, 100_000);
	await live.pump();
	live.upgrade(0);
	live.upgrade(1);
	await live.meet();
	const opened: ReturnType<typeof openAsset>[] = [];
	live.change(0, (mine) =>
		live.change(1, (theirs) => {
			const both = [mine, theirs];
			for (const wallet of both) wallet.reopen();
			opened.push(openAsset(s, both), openAsset(s, both));
		})
	);
	for (const { funding } of opened) live.chain.seed(funding);

	const ends: IItselfWorld['ends'] = [];
	const watch = (): void => {
		const node = live.nodes[0].node as unknown as {
			on(event: string, listener: (x: IPaymentInfo) => void): void;
		};
		for (const event of ENDS)
			node.on(event, ({ paymentHash }): void => {
				ends.push([event, paymentHash.toString('hex')]);
			});
	};
	/** The managers read each other's init, as over a connection. */
	const connect = (): void => {
		live.nodes.forEach(({ node }, i) => {
			const features = live.nodes[1 - i].node.getLocalFeatures();
			Object.assign(node.getChannelManager(), {
				peerManager: {
					getPeer: (): object => ({
						getRemoteInit: (): object => ({ features })
					}),
					sendToPeer: (_: string, type: number, payload: Buffer): void =>
						void live.sent.push({ from: i as 0 | 1, type, payload }),
					recyclePeer: (): void => undefined,
					disconnectPeer: (): void => undefined
				}
			});
		});
	};
	const { restart } = live;
	const w = Object.assign(live, {
		ids: {
			bitcoin: live.id,
			gold: opened[0].id,
			silver: opened[1].id
		},
		ends,
		sellsNothing: false,
		worth: (told: bigint): unknown => told,
		hold(): () => void {
			const peer = w.P as unknown as {
				dispatchIncomingHtlc?: (...htlc: unknown[]) => void;
			};
			const kept: unknown[][] = [];
			peer.dispatchIncomingHtlc = (...htlc): void => void kept.push(htlc);
			return (): void => {
				delete peer.dispatchIncomingHtlc;
				for (const htlc of kept) peer.dispatchIncomingHtlc!(...htlc);
			};
		},
		restart(i: 0 | 1): void {
			restart(i);
			connect();
			if (i === 0) watch();
		},
		swap(from: Kind, to: Kind, x: ISwapOptions = {}): Buffer {
			const { W, P, ids } = w;
			const invoice =
				x.of ??
				W.createInvoice({
					amountMsat: AMOUNT,
					description: 'swap',
					...x.invoice
				});
			const peer = Buffer.from(P.getNodeId(), 'hex');
			const scidOf = (kind: Kind): Buffer =>
				kind === 'bitcoin'
					? Buffer.from(
							W.getChannel(Buffer.from(ids.bitcoin, 'hex'))!.shortChannelId!,
							'hex'
					  )
					: QUOTES[kind];
			const route: Route = {
				hops: [
					{
						pubkey: peer,
						shortChannelId:
							from === 'bitcoin' ? scidOf(from) : Buffer.alloc(8, 1),
						amountToForwardMsat: AMOUNT + FEE,
						outgoingCltvValue: DELTA + 40
					},
					{
						pubkey: Buffer.from(W.getNodeId(), 'hex'),
						shortChannelId: scidOf(to),
						amountToForwardMsat: AMOUNT,
						outgoingCltvValue: DELTA
					}
				]
			};
			const sent = { total: AMOUNT };
			x.change?.(route, sent);
			x.told?.(invoice);
			W.sendPaymentToRoute(
				route,
				invoice.paymentHash,
				DELTA,
				invoice.paymentSecret,
				sent.total,
				undefined,
				undefined,
				undefined,
				{
					...(x.options ?? { toItself: true }),
					...(from !== 'bitcoin' && {
						assetPayment: {
							channelId: Buffer.from(ids[from], 'hex'),
							wireAmountMsat: CARRIER,
							allocations: [{ assetId: ASSETS[from], units: UNITS }]
						}
					})
				} as unknown as ISendToRouteOptions
			);
			return invoice.paymentHash;
		},
		has: (): bigint[] =>
			Object.values(w.ids).map(
				(id) => w.W.getChannel(Buffer.from(id, 'hex'))!.localBalanceMsat
			),
		settled(): void {
			for (const [kind, id] of Object.entries(w.ids)) {
				const [mine, theirs] = live.nodes.map(
					({ node }) => node.getChannel(Buffer.from(id, 'hex'))!
				);
				const said = JSON.stringify([
					mine.htlcCount,
					String(mine.localBalanceMsat),
					String(mine.remoteBalanceMsat)
				]);
				const wanted = JSON.stringify([
					0,
					String(theirs.remoteBalanceMsat),
					String(theirs.localBalanceMsat)
				]);
				if (said !== wanted)
					throw new Error(`${kind}: ${said} here, ${wanted} there`);
			}
			const errors = live.nodes.flatMap((n) => n.errors);
			if (errors.length) throw new Error(errors.join('; '));
		}
	}) as IItselfWorld;
	Object.defineProperties(w, {
		W: { get: (): LightningNode => live.nodes[0].node },
		P: { get: (): LightningNode => live.nodes[1].node }
	});
	watch();
	connect();
	await live.meet();
	await live.mine(7);
	return w;
}
