/**
 * #2187 Step 7 (contract section 9 with v1.1): the mixed world, forwards
 * between an asset channel of the overlay and one of the private splice
 * profile at the same forwarder B.
 *
 * `mixedWorld` is 5a's `profileForwardWorld` (B the forwarder, C the payee
 * over the profile) on the chain (`onChainWorld`), with E, a full overlay
 * node (`assetHost`), holding an asset channel of the overlay to B opened
 * by `openAssetChannel`. E's funding is seeded into the book, so B's
 * restarts keep the channel, and E's messages are routed to and from B on
 * every build of B (B's manager's peer manager stub, B's
 * `peerInitFeatures`). The book's `jump` and `block` also move E's height
 * (v1.1 NIT-7), so the overlay peer's own deadline arms run.
 *
 * Every member is opt-in: nothing here changes a world that does not call
 * `mixedWorld`. Texts are literals in the tests.
 */
import { Transaction } from 'bitcoinjs-lib';
import type { ChannelManager } from '../../../src/lightning/channel/channel-manager';
import type { ChannelResult } from '../../../src/lightning/channel/types';
import { OutputStatus, OutputType } from '../../../src/lightning/chain/types';
import { Feature, FeatureFlags } from '../../../src/lightning/features/flags';
import type { LightningNode } from '../../../src/lightning/node/lightning-node';
import {
	constructOnionPacket,
	encodeOnionPacket
} from '../../../src/lightning/onion/construct';
import type { Scratch } from './channel-type-pairs';
import { ASSET } from './asset-payments-round';
import { nextIdOf } from './asset-payments-outbox';
import { ChainBook, onChainWorld } from './asset-payments-chain';
import {
	C_SESSION,
	profileForwardWorld,
	type IProfileForwardWorld
} from './asset-payments-forward';
import {
	assetHost,
	openAssetChannel,
	type IAssetHost
} from './auxiliary-nodes';

/** The overlay's custom record of a unit amount (the reference provider's). */
export const UNITS_RECORD = 65536n;
/** E's overlay HTLC carrier, the dust limit. */
export const OVERLAY_CARRIER = 354_000n;

/** A unit amount as the overlay's custom records carry it. */
export function unitsRecord(units: bigint): Map<bigint, Buffer> {
	const amount = Buffer.alloc(8);
	amount.writeBigUInt64BE(units);
	return new Map([[UNITS_RECORD, amount]]);
}

/** What a peer that runs asset channels of the overlay advertises. */
function overlayFeatures(): FeatureFlags {
	const flags = FeatureFlags.empty();
	flags.setOptional(Feature.STATIC_REMOTE_KEY);
	flags.setOptional(Feature.OPTION_TAPROOT);
	flags.setOptional(Feature.OPTION_TAPROOT_OVERLAY);
	return flags;
}

export interface IMixedWorldOptions {
	generation: 5 | 6;
	/** 5b1's stand-in outgoing plain final lane G at B (X8). */
	outLane?: boolean;
	/** More fields of both nodes' `auxiliaryChannels`. */
	auxiliary?: Record<string, unknown>;
}

/** E's send to C through B (`eSend`). */
export interface IESend {
	hash: Buffer;
	/** What E's `sendPaymentToRoute` threw, if it did. */
	threw?: string;
}

/** C's add toward E through B (`cToE`). */
export interface ICToE {
	/** C's id of the HTLC. */
	id: bigint;
	hash: Buffer;
	ok: boolean;
	/** C's HTLC's expiry. */
	cltv: number;
	outgoingCltv: number;
}

export interface IMixedWorld {
	w: IProfileForwardWorld;
	book: ChainBook;
	/** The overlay peer. */
	e: IAssetHost;
	/** The asset channel of the overlay between E and B. */
	overlayId: Buffer;
	/** B's local alias of the overlay channel, as C's onion names it. */
	overlayAlias(): Buffer;
	/**
	 * E pays C's invoice through B over the overlay channel, its onion
	 * naming `scid` at B (default the profile alias): `units` of the
	 * overlay (default 5) on a 354,000 msat carrier, 6,000 msat to B.
	 */
	eSend(o?: {
		scid?: Buffer;
		units?: bigint;
		amountMsat?: bigint;
		hold?: boolean;
	}): IESend;
	/**
	 * C adds over the profile toward E's invoice (E's hold invoice with
	 * `hold`), its onion naming `scid` at B (default the overlay alias),
	 * `units` of ASSET (default 7).
	 */
	cToE(o?: { scid?: Buffer; units?: bigint; hold?: boolean }): ICToE;
	/** E's payments' status by hash. */
	ePayment(hash: Buffer): string | undefined;
	/** B's overlay channel's HTLCs: "<key> <state>". */
	overlayHtlcs(): string[];
	/** E goes away: nothing more between B and E until `reconnectE`. */
	dropE(): void;
	reconnectE(): Promise<void>;
	/**
	 * B's monitor of the overlay channel answers its offered HTLC `htlcId`
	 * timed out on the chain, the spend confirmed at `height` (0.3's seam).
	 */
	overlayOutOnChain(htlcId: bigint, height: number): void;
	/** One block on the book (B, C and E). */
	block(): Promise<void>;
	settle(n?: number): Promise<void>;
	close(): void;
}

/**
 * The mixed world (contract section 0.2 and 9): call inside
 * `withPaymentsSwitch` and `withAssetForwards`. Answers B's host with
 * `w.terms` toward the profile, and with terms for the overlay channel
 * (5 units, the dust carrier, 6,000 msat) for a profile inbound.
 */
export async function mixedWorld(
	s: Scratch,
	o: IMixedWorldOptions
): Promise<IMixedWorld> {
	const incoming = new Map<string, unknown>();
	const held: { e?: IAssetHost; w?: IProfileForwardWorld; up: boolean } = {
		up: true
	};
	const queue: (() => void)[] = [];
	let draining = false;
	const pump = (): void => {
		if (draining) return;
		draining = true;
		setImmediate((): void => {
			draining = false;
			while (queue.length) queue.shift()!();
		});
	};
	// B's routing to E, on every build of B.
	const route = (side: 0 | 1, node: LightningNode, m: ChannelManager): void => {
		const e = held.e;
		if (!e || side !== held.w?.B.side) return;
		const eId = e.node.getNodeId();
		const pm = (
			m as unknown as {
				peerManager: Record<string, (...a: unknown[]) => unknown>;
			}
		).peerManager;
		const send = pm.sendToPeer.bind(pm);
		const getPeer = pm.getPeer.bind(pm);
		pm.sendToPeer = (
			peer: unknown,
			type: unknown,
			payload: unknown
		): unknown => {
			if (peer !== eId) return send(peer, type, payload);
			if (held.up) {
				queue.push((): void =>
					e.node.handlePeerMessage(
						node.getNodeId(),
						type as number,
						payload as Buffer
					)
				);
				pump();
			}
			return undefined;
		};
		pm.getPeer = (peer: unknown): unknown =>
			peer === eId
				? held.up
					? { getRemoteInit: (): unknown => ({ features: overlayFeatures() }) }
					: undefined
				: getPeer(peer);
		const own = node as unknown as {
			peerInitFeatures(p: string): FeatureFlags | undefined;
		};
		const features = own.peerInitFeatures.bind(node);
		own.peerInitFeatures = (peer: string): FeatureFlags | undefined =>
			peer === eId ? overlayFeatures() : features(peer);
	};
	const { w, book } = await onChainWorld(async (beforeRestore) => {
		const fw = await profileForwardWorld(s, {
			generation: o.generation,
			outLane: o.outLane,
			beforeRestore,
			auxiliary: {
				resolveIncoming: (_p: string, id: Buffer): unknown =>
					incoming.get(id.toString('hex')),
				allowLegacyHtlcSignatures: (): boolean => true,
				...o.auxiliary
			},
			onBuild: route
		});
		return Object.assign(fw, {
			jump: async (h: number): Promise<void> => {
				await fw.pair.jump(h);
				held.e?.node.handleNewBlock(h);
				await fw.settle();
			}
		});
	});
	held.w = w;
	const e = assetHost(`mixed-e-${o.generation}`, 9170 + o.generation, {
		valueIncomingHtlc: ((c: { auxiliaryAmount?: bigint }): bigint =>
			(c.auxiliaryAmount ?? 0n) * 1000n) as never
	});
	held.e = e;
	route(w.B.side, w.B.node, w.B.manager);
	e.node.on(
		'message:outbound',
		(peer: string, type: number, payload: Buffer): void => {
			if (peer !== w.B.node.getNodeId() || !held.up) return;
			queue.push((): void =>
				w.B.node.handlePeerMessage(e.node.getNodeId(), type, payload)
			);
			pump();
		}
	);
	e.node.handleNewBlock(w.tip());
	const overlayId = await openAssetChannel(
		e,
		{
			node: w.B.node,
			incoming,
			broadcasts: [],
			errors: []
		} as unknown as IAssetHost,
		{ tag: `mixed-${o.generation}`, openerUnits: 1000n, acceptorUnits: 1000n }
	);
	// E's funding in the book, so that B's restarts find it on the chain.
	const funding = Transaction.fromHex(e.broadcasts[e.broadcasts.length - 1]);
	const bk = book as unknown as {
		seedAt(c: unknown, t: Transaction, h: number): void;
		chains: Map<string, unknown>;
		confirmed: { tx: Transaction; height: number }[];
	};
	for (const c of bk.chains.values()) bk.seedAt(c, funding, book.tip - 1);
	bk.confirmed.push({ tx: funding, height: book.tip - 1 });
	await book.advanceTo(book.tip + 1);
	const settle = async (n = 6): Promise<void> => {
		for (let k = 0; k < n; k++) await w.settle();
	};
	await settle(4);
	// The default answer: the profile toward C, the overlay toward E.
	w.answer.terms = (r: Record<string, unknown>): unknown =>
		(r.incoming as { kind?: string } | undefined)?.kind === 'profile'
			? {
					incomingValueMsat: 6_000n,
					...(r.outgoing
						? {}
						: {
								outgoingChannel: {
									channelId: Buffer.from(overlayId),
									peerPubkey: e.node.getNodeId()
								}
						  }),
					outgoingHtlc: {
						customRecords: unitsRecord(5n),
						wireAmountMsat: OVERLAY_CARRIER
					}
			  }
			: w.terms(r);
	const overlayState = (): ReturnType<
		NonNullable<ReturnType<ChannelManager['getChannel']>>['getFullState']
	> => w.B.manager.getChannel(overlayId)!.getFullState();
	const world: IMixedWorld = {
		w,
		book,
		e,
		overlayId,
		overlayAlias: (): Buffer => overlayState().scidAlias!,
		eSend(x = {}): IESend {
			const inv = w.invoice({
				amountMsat: x.amountMsat ?? 5_000n,
				hold: x.hold
			});
			const eScid = e.node
				.getChannelManager()
				.getChannel(overlayId)!
				.getFullState().remoteScidAlias!;
			let threw: string | undefined;
			try {
				e.node.sendPaymentToRoute(
					{
						hops: [
							{
								pubkey: Buffer.from(w.B.node.getNodeId(), 'hex'),
								shortChannelId: eScid,
								amountToForwardMsat: 6_000n,
								outgoingCltvValue: 184
							},
							{
								pubkey: Buffer.from(w.p.nodeIds[w.C.side], 'hex'),
								shortChannelId: x.scid ?? w.alias(),
								amountToForwardMsat: x.amountMsat ?? 5_000n,
								outgoingCltvValue: 144
							}
						]
					} as never,
					inv.paymentHash,
					144,
					inv.paymentSecret,
					undefined,
					undefined,
					undefined,
					undefined,
					{
						assetPayment: {
							channelId: overlayId,
							wireAmountMsat: OVERLAY_CARRIER,
							customRecords: unitsRecord(x.units ?? 5n)
						}
					} as never
				);
			} catch (err) {
				threw = err instanceof Error ? err.message : String(err);
			}
			return { hash: inv.paymentHash, ...(threw !== undefined && { threw }) };
		},
		cToE(x = {}): ICToE {
			const inv = e.node.createInvoice({
				amountMsat: 5_000n,
				description: 'mixed',
				...(x.hold && { hold: true })
			});
			const outgoingCltv = w.tip() + 144;
			const cltv = outgoingCltv + 40;
			const onion = encodeOnionPacket(
				constructOnionPacket(
					C_SESSION,
					[
						{
							pubkey: Buffer.from(w.p.nodeIds[w.B.side], 'hex'),
							payload: {
								amountToForwardMsat: 5_000n,
								outgoingCltvValue: outgoingCltv,
								shortChannelId: x.scid ?? world.overlayAlias()
							}
						},
						{
							pubkey: Buffer.from(e.node.getNodeId(), 'hex'),
							payload: {
								amountToForwardMsat: 5_000n,
								outgoingCltvValue: outgoingCltv,
								paymentSecret: inv.paymentSecret!,
								totalMsat: 5_000n
							}
						}
					],
					inv.paymentHash
				)
			);
			const id = nextIdOf(w.C.store, w.p.id);
			const result = (
				w.C.manager.addHtlc.bind(w.C.manager) as unknown as (
					...a: unknown[]
				) => ChannelResult
			)(
				w.p.channelId,
				1_000_000n,
				inv.paymentHash,
				cltv,
				onion,
				undefined,
				undefined,
				{
					expectedHtlcId: id,
					allocations: [{ assetId: ASSET, units: x.units ?? 7n }]
				}
			);
			return {
				id,
				hash: inv.paymentHash,
				ok: result.ok === true,
				cltv,
				outgoingCltv
			};
		},
		ePayment: (hash: Buffer): string | undefined =>
			e.node.getPayment(hash)?.status,
		overlayHtlcs: (): string[] =>
			[...overlayState().htlcs.entries()].map(
				([k, h]): string => `${k} ${String(h.state)}`
			),
		dropE(): void {
			held.up = false;
			e.node.getChannelManager().handlePeerDisconnected(w.B.node.getNodeId());
			w.B.manager.handlePeerDisconnected(e.node.getNodeId());
		},
		async reconnectE(): Promise<void> {
			held.up = true;
			e.node.getChannelManager().handlePeerReconnected(w.B.node.getNodeId());
			w.B.manager.handlePeerReconnected(e.node.getNodeId());
			await settle();
		},
		overlayOutOnChain(htlcId: bigint, height: number): void {
			const hash = overlayState().htlcs.get(`offered-${htlcId}`)!.paymentHash;
			const m = w.B.manager as unknown as {
				getMonitor(id: Buffer): unknown;
			};
			const real = m.getMonitor.bind(m);
			m.getMonitor = (cid: Buffer): unknown =>
				cid.equals(overlayId)
					? {
							getTrackedOutputs: (): unknown[] => [
								{
									outputType: OutputType.OFFERED_HTLC,
									isSecondLevelHtlc: false,
									htlcId,
									paymentHash: hash,
									resolutionTxid: 'aa'.repeat(32),
									status: OutputStatus.SPEND_CONFIRMED,
									confirmationHeight: height,
									spendReverifyPending: false
								}
							],
							spendShowsPreimage: (): boolean => false,
							offeredAuxiliaryHtlcAbsent: (): boolean => false
					  }
					: real(cid);
		},
		block: (): Promise<void> => book.advanceTo(book.tip + 1),
		settle,
		close(): void {
			w.close();
			e.node.removeAllListeners();
			e.node.destroy();
		}
	};
	return world;
}
