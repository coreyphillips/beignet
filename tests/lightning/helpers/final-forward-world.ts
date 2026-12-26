/**
 * #2187 Step 1 (P0): forwards over a plain final channel, at the node level.
 *
 * Payer A, primary B and wallets C (and D). A-B is a real loopback ordinary
 * channel. B-C (F) and B-D (G) stand in for plain final channels through the
 * ChannelManager seams final-payment-routing.test.ts stubs, on one shared
 * model of each channel's ledger: per-side next ids, the HTLCs both views
 * list, adds that can be refused, withheld, held or moved, and removals that
 * lock (leave both views) before their delivery runs, which can be held.
 * B runs over a SqliteStorage file, so a test can stop and start it: the
 * stubs are installed in `beforeRestore`, as the node calls it before its
 * restore.
 *
 * Members a test reaches that do not exist yet go through `member` and
 * `field`, which fail with "not implemented: <name>".
 */
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { LightningNode } from '../../../src/lightning/node/lightning-node';
import type {
	INodeConfig,
	IChannelInfo
} from '../../../src/lightning/node/types';
import {
	ChannelState,
	HtlcDirection,
	HtlcState,
	type ChannelResult,
	type IHtlcEntry
} from '../../../src/lightning/channel/types';
import { sha256 } from '../../../src/lightning/crypto/provider';
import { SqliteStorage } from '../../../src/lightning/storage/sqlite-storage';
import type { IStorageBackend } from '../../../src/lightning/storage/types';
import { createNode, makeNodeConfig, openReadyChannel } from './loopback-nodes';

export type Name = 'A' | 'B' | 'C' | 'D';
export type Wallet = 'C' | 'D';
export type LaneName = 'F' | 'G';

/** A member that does not exist yet fails here, by name. */
export function member<T extends (...args: never[]) => unknown>(
	obj: object,
	name: string
): T {
	const fn = (obj as Record<string, unknown>)[name];
	if (typeof fn !== 'function') throw new Error('not implemented: ' + name);
	return (fn as T).bind(obj) as T;
}

/** A field that does not exist yet fails here, by name. */
export function field<T>(obj: object, name: string): T {
	const value = (obj as Record<string, unknown>)[name];
	if (value === undefined) throw new Error('not implemented: ' + name);
	return value as T;
}

export interface ILaneHtlc {
	id: bigint;
	from: Name;
	amountMsat: bigint;
	paymentHash: Buffer;
	cltvExpiry: number;
	onion: Buffer;
	blindingPoint?: Buffer;
}

/** How a side's next add over the lane goes. */
export type AddMode =
	| { kind: 'deliver' }
	| { kind: 'refuse'; error: string }
	| { kind: 'withhold' }
	| { kind: 'hold' }
	/** The ledger's next id moves before the add is judged. */
	| { kind: 'bump' }
	/** The process stops: nothing of the add is staged. */
	| { kind: 'stop' }
	/** The add throws, as a transport fault would. */
	| { kind: 'throw' };

/** How a side's removals (fulfil, fail) of the peer's HTLCs go. */
export type RemovalMode =
	| { kind: 'deliver' }
	| { kind: 'refuse'; error: string }
	/** The removal locks at once; its delivery to the peer waits for `release`. */
	| { kind: 'hold-delivery' };

export interface IAddRecord {
	by: Name;
	lane: LaneName;
	amountMsat: bigint;
	paymentHash: Buffer;
	cltvExpiry: number;
	blindingPoint?: Buffer;
	options?: Record<string, unknown>;
}

export interface ILane {
	name: LaneName;
	id: Buffer;
	wallet: Wallet;
	/** Each side's local alias (the one in its channel_ready). */
	alias: Record<string, Buffer>;
	/** Each side's next local HTLC id. */
	next: Record<string, bigint>;
	/** Locked HTLCs, keyed `${offerer}:${id}`. */
	htlcs: Map<string, ILaneHtlc>;
	/** false: the current type is an asset type, and the update status is null. */
	plain: boolean;
	/** A side's listing marked auxiliary or not, whatever `plain` says (default: !plain). */
	auxiliaryRow: Record<string, boolean | undefined>;
	state: Record<string, ChannelState>;
	/** false: that side's stored peer ready has no alias. */
	peerAlias: Record<string, boolean>;
	/** Whether that side's local ready exists (its alias is listed). */
	localReady: Record<string, boolean>;
	addMode: Record<string, AddMode>;
	removalMode: Record<string, RemovalMode>;
	/** Corrupt the onion of the side's next add. */
	corrupt: Record<string, boolean>;
	/** Adds and removals held back, in order. */
	held: Array<() => void>;
	/** Fulfils of `${to}:${id}` locked and not yet delivered to `to`. */
	undeliveredFulfils: Set<string>;
	/**
	 * #2187 Before Step 6, the ends PR (opt-in): the preimage of every
	 * fulfil that locked on the lane, by payment hash hex, as both ledgers'
	 * histories keep it after the delivery is acked.
	 */
	ledger: Map<string, Buffer>;
	/** While true, the ledger's history read throws (an unreadable journal). */
	ledgerThrows: boolean;
	adds: IAddRecord[];
	log: string[];
	/** `${offerer}:${id}` of offers that timed out on the chain. */
	terminal: Set<string>;
	/** The update status throws (an unreadable ledger). */
	statusThrows: boolean;
	/** Malformed fails each side sent: their sha256_of_onion and code. */
	malformed: Array<{
		by: Name;
		id: bigint;
		sha256OfOnion: Buffer;
		code: number;
	}>;
}

export interface IWorldOptions {
	tag: string;
	/** Next local ids: B's on F, B's on G, C's, D's. */
	nextIds?: { BF?: bigint; BG?: bigint; C?: bigint; D?: bigint };
	/** B funds A-B, so B has outbound to A. */
	bOpens?: boolean;
	/** D over a second final channel G. */
	secondWallet?: boolean;
	/** Emit 'channel:final-usable' on both sides of each lane at build (default true). */
	usable?: boolean;
	/** Each lane's local readies exist at build (default true). */
	localReady?: boolean;
	/** Run before B's restore, on every B built (first and restarted). */
	beforeRestoreB?: (node: LightningNode) => void;
	/** Every node's acceptable chain hashes (default none: any chain). */
	chainHashes?: Buffer[];
}

/** B's forwarding defaults in this world, apart from every other node's. */
export const B_POLICY = {
	feeBaseMsat: 2000,
	feePropMillionths: 100,
	cltvDelta: 50
};
/** Every other node's forwarding defaults (the engine's). */
export const DEFAULT_POLICY = {
	feeBaseMsat: 1000,
	feePropMillionths: 1,
	cltvDelta: 40
};
export const PLAIN_TYPE_HEX = '0100000000000000000000';
export const WORLD_HEIGHT = 200;

export function feeOf(
	amountMsat: bigint,
	policy: { feeBaseMsat: number; feePropMillionths: number } = B_POLICY
): bigint {
	return (
		BigInt(policy.feeBaseMsat) +
		(amountMsat * BigInt(policy.feePropMillionths)) / 1_000_000n
	);
}

export const tick = (): Promise<void> =>
	new Promise<void>((resolve) => setImmediate(resolve));

export async function settle(rounds = 40): Promise<void> {
	for (let i = 0; i < rounds; i++) await tick();
}

export interface IWorld {
	tag: string;
	nodes: Record<Name, LightningNode>;
	readonly A: LightningNode;
	readonly B: LightningNode;
	readonly C: LightningNode;
	readonly D: LightningNode;
	ab: Buffer;
	lanes: Record<LaneName, ILane>;
	F: ILane;
	G: ILane;
	/** B's storage file. */
	file: string;
	/** B's current storage (a reopened one after a restart). */
	storage(): SqliteStorage;
	/** Set by an add in 'stop' mode: B's process stopped (the wire drops it; a test refuses its writes). */
	dead: { val: boolean };
	/** Every message a node sent, as `${from}>${to}:${type}`, with its payload. */
	wire: Array<{ from: Name; to: Name; type: number; payload: Buffer }>;
	/** B's structured logs, as `action` and data. */
	logs: Array<{ action: string; data: Record<string, unknown> }>;
	/** B's node errors. */
	errors: Array<{ code: string; message: string }>;
	/** Emit 'channel:final-usable' for the lane on that side. */
	usable(lane: LaneName, side: Name): void;
	/** Run the held adds and removals of the lane, oldest first. */
	release(lane: LaneName): void;
	/** Deliver the lane's add again to its receiver, as a redelivery does. */
	redeliver(lane: LaneName, from: Name, id: bigint): void;
	/** Stop B and start it again over its file, then reconnect A and B. */
	restartB(beforeReconnect?: (node: LightningNode) => void): Promise<void>;
	/** B's links, as `${outChannel}:${part} <- ${inChannel}:${id}` with names. */
	links(): string[];
	/** B's stored links, in the same form. */
	storedLinks(): string[];
	/** The name of a channel id (AB, F, G) or its hex. */
	nameOf(id: Buffer | string): string;
	/** A's own alias of A-B, and B's own alias of A-B. */
	abAlias(side: 'A' | 'B'): Buffer;
	close(): void;
}

export async function finalForwardWorld(
	options: IWorldOptions
): Promise<IWorld> {
	const { tag } = options;
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'final-forward-'));
	const file = path.join(dir, 'b.db');
	const storages: SqliteStorage[] = [];
	const dead = { val: false };
	const openStorage = (): SqliteStorage => {
		const s = new SqliteStorage(file);
		s.open();
		storages.push(s);
		return s;
	};
	let current = openStorage();
	const seed: Record<Name, number> = { A: 1, B: 2, C: 3, D: 4 };
	const chains: Partial<INodeConfig> = options.chainHashes
		? { chainHashes: options.chainHashes }
		: {};
	const bConfig: Partial<INodeConfig> = {
		...chains,
		forwarding: {
			feeBaseMsat: B_POLICY.feeBaseMsat,
			feePropMillionths: B_POLICY.feePropMillionths,
			cltvDelta: B_POLICY.cltvDelta
		}
	} as Partial<INodeConfig>;
	const lane = (
		name: LaneName,
		wallet: Wallet,
		bNext: bigint,
		wNext: bigint
	): ILane => ({
		name,
		id: crypto.randomBytes(32),
		wallet,
		alias: { B: crypto.randomBytes(8), [wallet]: crypto.randomBytes(8) },
		next: { B: bNext, [wallet]: wNext },
		htlcs: new Map(),
		plain: true,
		auxiliaryRow: {},
		state: { B: ChannelState.NORMAL, [wallet]: ChannelState.NORMAL },
		peerAlias: { B: true, [wallet]: true },
		localReady: {
			B: options.localReady !== false,
			[wallet]: options.localReady !== false
		},
		addMode: {},
		removalMode: {},
		corrupt: {},
		held: [],
		undeliveredFulfils: new Set(),
		ledger: new Map(),
		ledgerThrows: false,
		adds: [],
		log: [],
		terminal: new Set(),
		statusThrows: false,
		malformed: []
	});
	const lanes = {
		F: lane('F', 'C', options.nextIds?.BF ?? 5n, options.nextIds?.C ?? 9n),
		G: lane('G', 'D', options.nextIds?.BG ?? 3n, options.nextIds?.D ?? 7n)
	};
	const active: LaneName[] = options.secondWallet ? ['F', 'G'] : ['F'];
	const nodes = {} as Record<Name, LightningNode>;
	const down = new Set<Name>();
	const wire: IWorld['wire'] = [];
	const logs: IWorld['logs'] = [];
	const errors: IWorld['errors'] = [];
	let holding = false;
	const queue: Array<() => void> = [];
	const nameOfNode = (pubkey: string): Name | undefined =>
		(Object.keys(nodes) as Name[]).find((n) => nodes[n].getNodeId() === pubkey);
	const cmOf = (
		n: Name
	): Record<string, unknown> & {
		emit: (event: string, ...args: unknown[]) => boolean;
		recordPreimage: (hash: Buffer, preimage: Buffer) => void;
	} =>
		nodes[n].getChannelManager() as unknown as Record<string, unknown> & {
			emit: (event: string, ...args: unknown[]) => boolean;
			recordPreimage: (hash: Buffer, preimage: Buffer) => void;
		};
	const connect = (n: Name): void => {
		const self = nodes[n];
		self.on('message:outbound', (pk: string, type: number, p: Buffer) => {
			// A stopped process, or the one a restart replaced, says nothing.
			if (down.has(n) || nodes[n] !== self) return;
			const to = nameOfNode(pk);
			if (!to || down.has(to)) return;
			wire.push({ from: n, to, type, payload: Buffer.from(p) });
			const send = (): void => {
				if (!down.has(to) && !down.has(n))
					nodes[to].handlePeerMessage(nodes[n].getNodeId(), type, p);
			};
			if (holding) queue.push(send);
			else send();
		});
	};
	/** B's errors and logs, heard from before its restore. */
	const listen = (node: LightningNode): void => {
		node.on('node:error', (e: { code: string; message: string }) => {
			errors.push({ code: e.code, message: e.message });
		});
		node.on('log', (l: { action: string; data: Record<string, unknown> }) => {
			logs.push({ action: l.action, data: l.data });
		});
	};
	const peerOf = (l: ILane, side: Name): Name =>
		side === 'B' ? l.wallet : 'B';
	const lanesOf = (side: Name): ILane[] =>
		active
			.map((n) => lanes[n])
			.filter((l) => side === 'B' || l.wallet === side);
	const findLane = (side: Name, id: Buffer | string): ILane | undefined =>
		lanesOf(side).find((l) =>
			typeof id === 'string' ? l.id.toString('hex') === id : l.id.equals(id)
		);
	const entryOf = (h: ILaneHtlc): IHtlcEntry => ({
		id: h.id,
		direction: HtlcDirection.RECEIVED,
		state: HtlcState.COMMITTED,
		amountMsat: h.amountMsat,
		paymentHash: h.paymentHash,
		cltvExpiry: h.cltvExpiry,
		onionRoutingPacket: h.onion,
		blindingPoint: h.blindingPoint,
		addLocallyRevoked: true,
		addRemotelyRevoked: true
	});
	const deliver = (to: Name, run: () => void): void => {
		if (down.has(to)) return;
		run();
	};
	const deliverAdd = (l: ILane, h: ILaneHtlc): void =>
		deliver(peerOf(l, h.from), () => {
			cmOf(peerOf(l, h.from)).emit(
				'htlc:forwarded',
				l.id,
				h.id,
				h.amountMsat,
				h.paymentHash
			);
		});
	const refused = (error: string): ChannelResult => ({
		ok: false,
		actions: [],
		error,
		admissionRejected: true
	});
	/**
	 * A removal by `side` of the peer's HTLC `id`: it locks (leaves both
	 * views) on the next turn, then its delivery runs on the peer's manager.
	 */
	const removal = (
		l: ILane,
		side: Name,
		id: bigint,
		what: string,
		run: (peerCm: ReturnType<typeof cmOf>) => void,
		fulfil: boolean,
		preimage?: Buffer
	): ChannelResult => {
		const mode = l.removalMode[side] ?? { kind: 'deliver' };
		l.log.push(`${side} ${what} ${l.name} id=${id}`);
		if (side === 'B' && dead.val) return refused('world: stopped');
		if (mode.kind === 'refuse')
			return { ok: false, actions: [], error: mode.error };
		const peer = peerOf(l, side);
		const key = peer + ':' + id;
		if (!l.htlcs.has(key))
			return {
				ok: false,
				actions: [],
				error: 'Multiple resolutions for one HTLC'
			};
		const lock = (): void => {
			const h = l.htlcs.get(key);
			// The ledgers' histories keep a locked fulfil's preimage.
			if (fulfil && h && preimage)
				l.ledger.set(h.paymentHash.toString('hex'), preimage);
			l.htlcs.delete(key);
		};
		const send = (): void => {
			l.undeliveredFulfils.delete(peer + ':' + id);
			deliver(peer, () => run(cmOf(peer)));
		};
		if (mode.kind === 'hold-delivery') {
			lock();
			if (fulfil) l.undeliveredFulfils.add(peer + ':' + id);
			l.held.push(send);
			return { ok: true, actions: [] };
		}
		setImmediate(() => {
			lock();
			send();
		});
		return { ok: true, actions: [] };
	};
	const install = (side: Name, node: LightningNode): void => {
		const mine = lanesOf(side);
		if (!mine.length) return;
		const cm = node.getChannelManager() as unknown as Record<
			string,
			(...args: never[]) => unknown
		>;
		const orig = {
			info: cm.finalOpeningInfo.bind(cm) as (id?: Buffer) => IChannelInfo[],
			status: cm.finalUpdateStatus.bind(cm) as (id: string) => unknown,
			received: cm.finalReceivedHtlc.bind(cm) as (
				id: Buffer,
				htlcId: bigint
			) => IHtlcEntry | undefined,
			offered: cm.finalOfferedHtlc.bind(cm) as (
				id: string,
				htlcId: bigint,
				hash: Buffer
			) => unknown,
			minimum: cm.finalRemoteHtlcMinimum.bind(cm) as (id: Buffer) => bigint,
			// The manager's own history read, when the build has one.
			ledger:
				typeof cm.finalLedgerPreimage === 'function'
					? (cm.finalLedgerPreimage.bind(cm) as (
							id: string,
							hash: Buffer
					  ) => Buffer | undefined)
					: undefined,
			peer: cm.getPeerForChannel.bind(cm) as (id: Buffer) => string | undefined,
			count: cm.countChannelsWithPeer.bind(cm) as (pubkey: string) => number,
			add: cm.addHtlc.bind(cm) as (...args: unknown[]) => ChannelResult,
			fulfil: cm.fulfillHtlc.bind(cm) as (...args: unknown[]) => ChannelResult,
			fail: cm.failHtlc.bind(cm) as (...args: unknown[]) => ChannelResult,
			malformed: cm.failMalformedHtlc.bind(cm) as (
				...args: unknown[]
			) => ChannelResult
		};
		const stubs: Record<string, unknown> = {
			finalOpeningInfo: (id?: Buffer): IChannelInfo[] => [
				...(id ? orig.info(id) : orig.info()),
				...mine
					.filter((l) => !id || l.id.equals(id))
					.map(
						(l): IChannelInfo => ({
							...(l.auxiliaryRow[side] ?? !l.plain
								? { auxiliary: true as const }
								: {}),
							channelId: l.id,
							channelType: Buffer.from(PLAIN_TYPE_HEX, 'hex'),
							peerPubkey: nodes[peerOf(l, side)].getNodeId(),
							state: l.state[side],
							localBalanceMsat: 50_000_000n,
							remoteBalanceMsat: 50_000_000n,
							fundingSatoshis: 100_000n,
							...(l.localReady[side]
								? { shortChannelId: l.alias[side].toString('hex') }
								: {}),
							htlcUsable: l.plain && l.state[side] === ChannelState.NORMAL,
							spendableOutboundMsat: 40_000_000n,
							peerHtlcMinimumMsat: 1000n,
							isPrivate: true,
							htlcCount: l.htlcs.size
						})
					)
			],
			finalAliases: (
				id?: Buffer
			): Array<{
				channelId: Buffer;
				local?: Buffer;
				peer?: Buffer;
			}> =>
				mine
					.filter((l) => !id || l.id.equals(id))
					.map((l) => ({
						channelId: l.id,
						...(l.localReady[side] ? { local: l.alias[side] } : {}),
						...(l.peerAlias[side] && l.localReady[peerOf(l, side)]
							? { peer: l.alias[peerOf(l, side)] }
							: {})
					})),
			finalUpdateStatus: (id: string): unknown => {
				const l = findLane(side, id);
				if (!l) return orig.status(id);
				if (l.statusThrows) throw new Error('world: status unreadable');
				if (!l.plain) return null;
				return {
					nextLocalHtlcId: l.next[side],
					nextPeerHtlcId: l.next[peerOf(l, side)],
					localHeight: 1n,
					remoteHeight: 1n,
					localBalanceMsat: 50_000_000n,
					remoteBalanceMsat: 50_000_000n,
					spendableOutboundMsat: 40_000_000n,
					pending: null,
					needsPeerCommitment: false,
					htlcs: [...l.htlcs.values()].map((h) => ({
						id: h.id,
						offeredBy: h.from === side ? 'local' : 'peer',
						amountMsat: h.amountMsat,
						paymentHash: h.paymentHash,
						cltvExpiry: h.cltvExpiry,
						onionPacket: h.onion,
						blindingPoint: h.blindingPoint
					}))
				};
			},
			finalReceivedHtlc: (
				id: Buffer,
				htlcId: bigint
			): IHtlcEntry | undefined => {
				const l = findLane(side, id);
				if (!l) return orig.received(id, htlcId);
				const h = l.plain
					? l.htlcs.get(peerOf(l, side) + ':' + htlcId)
					: undefined;
				return h && entryOf(h);
			},
			finalOfferedHtlc: (id: string, htlcId: bigint, hash: Buffer): unknown => {
				const l = findLane(side, id);
				if (!l) return orig.offered(id, htlcId, hash);
				const h = l.htlcs.get(side + ':' + htlcId);
				return h && h.paymentHash.equals(hash)
					? {
							amountMsat: h.amountMsat,
							cltvExpiry: h.cltvExpiry,
							onChain: false,
							terminal: l.terminal.has(side + ':' + htlcId)
					  }
					: null;
			},
			finalFulfilUndelivered: (id: string, htlcId: bigint): boolean => {
				const l = findLane(side, id);
				return !!l && l.undeliveredFulfils.has(side + ':' + htlcId);
			},
			finalLedgerPreimage: (id: string, hash: Buffer): Buffer | undefined => {
				const l = findLane(side, id);
				if (!l) return orig.ledger?.(id, hash);
				if (l.ledgerThrows) throw new Error('world: ledger unreadable');
				return l.ledger.get(hash.toString('hex'));
			},
			finalRemoteHtlcMinimum: (id: Buffer): bigint =>
				findLane(side, id) ? 1000n : orig.minimum(id),
			// The manager counts its final channels with a peer, as the final
			// transport tracks them.
			countChannelsWithPeer: (pubkey: string): number =>
				orig.count(pubkey) +
				mine.filter((l) => nodes[peerOf(l, side)].getNodeId() === pubkey)
					.length,
			getPeerForChannel: (id: Buffer): string | undefined => {
				const l = findLane(side, id);
				return l ? nodes[peerOf(l, side)].getNodeId() : orig.peer(id);
			},
			addHtlc: (
				id: Buffer,
				amountMsat: bigint,
				paymentHash: Buffer,
				cltvExpiry: number,
				onion: Buffer,
				blindingPoint?: Buffer,
				skimmed?: bigint,
				addOptions?: Record<string, unknown>
			): ChannelResult => {
				const l = findLane(side, id);
				if (!l)
					return orig.add(
						id,
						amountMsat,
						paymentHash,
						cltvExpiry,
						onion,
						blindingPoint,
						skimmed,
						addOptions
					);
				if (!l.plain)
					return refused(`Channel not found: ${id.toString('hex')}`);
				if (side === 'B' && dead.val) return refused('world: stopped');
				const mode = l.addMode[side] ?? { kind: 'deliver' };
				l.adds.push({
					by: side,
					lane: l.name,
					amountMsat,
					paymentHash,
					cltvExpiry,
					blindingPoint,
					options: addOptions && { ...addOptions }
				});
				if (mode.kind === 'stop') {
					dead.val = true;
					down.add(side);
					return refused('world: stopped');
				}
				if (mode.kind === 'bump') {
					l.next[side]++;
					l.addMode[side] = { kind: 'deliver' };
				}
				if (
					addOptions?.customRecords ||
					addOptions?.forwardOf ||
					addOptions?.forwardTerms ||
					(addOptions?.expectedHtlcId !== undefined &&
						addOptions.expectedHtlcId !== l.next[side])
				)
					return refused('Final HTLC parameters cannot be admitted');
				if (mode.kind === 'refuse') return refused(mode.error);
				if (mode.kind === 'throw') throw new Error('world: the add threw');
				const htlcId = l.next[side]++;
				const bytes = Buffer.from(onion);
				if (l.corrupt[side]) {
					bytes[bytes.length - 1] ^= 0xff;
					l.corrupt[side] = false;
				}
				const h: ILaneHtlc = {
					id: htlcId,
					from: side,
					amountMsat,
					paymentHash,
					cltvExpiry,
					onion: bytes,
					blindingPoint
				};
				l.htlcs.set(side + ':' + htlcId, h);
				l.log.push(`${side} add ${l.name} id=${htlcId}`);
				if (mode.kind === 'withhold' || mode.kind === 'hold') {
					l.held.push(() => deliverAdd(l, h));
					return mode.kind === 'withhold'
						? { ok: true, actions: [], sendsWithheld: true }
						: { ok: true, actions: [] };
				}
				setImmediate(() => deliverAdd(l, h));
				return { ok: true, actions: [] };
			},
			fulfillHtlc: (
				id: Buffer,
				htlcId: bigint,
				preimage: Buffer
			): ChannelResult => {
				const l = findLane(side, id);
				if (!l) return orig.fulfil(id, htlcId, preimage);
				return removal(
					l,
					side,
					htlcId,
					'fulfil',
					(peerCm) => {
						peerCm.recordPreimage(sha256(preimage), preimage);
						peerCm.emit('htlc:fulfilled', l.id, htlcId, preimage, true);
					},
					true,
					preimage
				);
			},
			failHtlc: (
				id: Buffer,
				htlcId: bigint,
				reason: Buffer,
				direction?: HtlcDirection
			): ChannelResult => {
				const l = findLane(side, id);
				if (!l) return orig.fail(id, htlcId, reason, direction);
				return removal(
					l,
					side,
					htlcId,
					'fail',
					(peerCm) => {
						peerCm.emit('htlc:failed', l.id, htlcId, reason, undefined);
					},
					false
				);
			},
			failMalformedHtlc: (
				id: Buffer,
				htlcId: bigint,
				sha256OfOnion: Buffer,
				code: number
			): ChannelResult => {
				const l = findLane(side, id);
				if (!l) return orig.malformed(id, htlcId, sha256OfOnion, code);
				l.malformed.push({ by: side, id: htlcId, sha256OfOnion, code });
				return removal(
					l,
					side,
					htlcId,
					'fail-malformed',
					(peerCm) => {
						peerCm.emit('htlc:failed', l.id, htlcId, sha256OfOnion, code);
					},
					false
				);
			}
		};
		Object.assign(cm, stubs);
	};
	const build = (n: Name): LightningNode => {
		const node =
			n === 'B'
				? createNode(tag, seed.B, current, {
						...bConfig,
						beforeRestore: (built: LightningNode): void => {
							nodes.B = built;
							listen(built);
							install('B', built);
							options.beforeRestoreB?.(built);
						}
				  })
				: createNode(tag, seed[n], undefined, chains);
		if (n !== 'B') node.on('node:error', () => undefined);
		nodes[n] = node;
		if (n !== 'B') install(n, node);
		connect(n);
		return node;
	};
	for (const n of ['A', 'B', 'C', 'D'] as const) build(n);
	const ab = options.bOpens
		? openReadyChannel(nodes.B, nodes.A, 2_000_000n)
		: openReadyChannel(nodes.A, nodes.B, 2_000_000n);
	for (const n of ['A', 'B', 'C', 'D'] as const)
		nodes[n].handleNewBlock(WORLD_HEIGHT);
	await settle();
	const usable = (l: LaneName, side: Name): void => {
		cmOf(side).emit('channel:final-usable', lanes[l].id);
	};
	if (options.usable !== false)
		for (const l of active) {
			usable(l, 'B');
			usable(l, lanes[l].wallet);
		}
	await settle();
	const nameOf = (id: Buffer | string): string => {
		const hex = typeof id === 'string' ? id : id.toString('hex');
		if (hex === ab.toString('hex')) return 'AB';
		for (const l of active) if (lanes[l].id.toString('hex') === hex) return l;
		return hex.slice(0, 8);
	};
	const linkText = (outKey: string, inId: Buffer, inHtlcId: bigint): string => {
		const [out, part] = outKey.split(':');
		return `${nameOf(out)}:${part} <- ${nameOf(inId)}:${inHtlcId}`;
	};
	const world: IWorld = {
		tag,
		nodes,
		get A(): LightningNode {
			return nodes.A;
		},
		get B(): LightningNode {
			return nodes.B;
		},
		get C(): LightningNode {
			return nodes.C;
		},
		get D(): LightningNode {
			return nodes.D;
		},
		ab,
		lanes,
		F: lanes.F,
		G: lanes.G,
		file,
		storage: (): SqliteStorage => current,
		dead,
		wire,
		logs,
		errors,
		usable,
		release(l: LaneName): void {
			for (const run of lanes[l].held.splice(0)) run();
		},
		redeliver(l: LaneName, from: Name, id: bigint): void {
			const h = lanes[l].htlcs.get(from + ':' + id);
			if (!h) throw new Error('world: no such HTLC to redeliver');
			deliverAdd(lanes[l], h);
		},
		async restartB(
			beforeReconnect?: (node: LightningNode) => void
		): Promise<void> {
			down.add('B');
			dead.val = true;
			const old = nodes.B;
			old.destroy();
			nodes.A.getChannelManager().handlePeerDisconnected(old.getNodeId());
			await settle(5);
			dead.val = false;
			current = openStorage();
			build('B');
			down.delete('B');
			beforeReconnect?.(nodes.B);
			holding = true;
			nodes.B.getChannelManager().handlePeerReconnected(nodes.A.getNodeId());
			nodes.A.getChannelManager().handlePeerReconnected(nodes.B.getNodeId());
			while (queue.length) queue.shift()!();
			holding = false;
			await settle();
		},
		links(): string[] {
			return [
				...(
					nodes.B as unknown as {
						forwardedHtlcs: Map<
							string,
							{ inChannelId: Buffer; inHtlcId: bigint }
						>;
					}
				).forwardedHtlcs.entries()
			].map(([k, v]) => linkText(k, v.inChannelId, v.inHtlcId));
		},
		storedLinks(): string[] {
			const s = new SqliteStorage(file);
			s.open();
			try {
				return s
					.loadAllForwardedHtlcs()
					.map((r) => linkText(r.outKey, r.inChannelId, r.inHtlcId));
			} finally {
				s.close();
			}
		},
		nameOf,
		abAlias(side: 'A' | 'B'): Buffer {
			return nodes[side].getChannelManager().getChannel(ab)!.getFullState()
				.scidAlias!;
		},
		close(): void {
			for (const n of ['A', 'B', 'C', 'D'] as const) {
				try {
					nodes[n].destroy();
				} catch {
					// already destroyed
				}
			}
			for (const s of storages) {
				try {
					s.close();
				} catch {
					// already closed
				}
			}
			fs.rmSync(dir, { recursive: true, force: true });
		}
	};
	return world;
}

/** A route over explicit hops; cltv values are relative, as the router's. */
export interface IHop {
	pubkey: Buffer;
	shortChannelId: Buffer;
	amountToForwardMsat: bigint;
	outgoingCltvValue: number;
}

export function hop(
	node: LightningNode,
	shortChannelId: Buffer,
	amountToForwardMsat: bigint,
	outgoingCltvValue: number
): IHop {
	return {
		pubkey: Buffer.from(node.getNodeId(), 'hex'),
		shortChannelId,
		amountToForwardMsat,
		outgoingCltvValue
	};
}

/** Send along explicit hops for an invoice the payee made (or a hash it does not know). */
export function pay(
	payer: LightningNode,
	hops: IHop[],
	paymentHash: Buffer,
	paymentSecret?: Buffer
): ReturnType<LightningNode['sendPaymentToRoute']> {
	return payer.sendPaymentToRoute(
		{ hops } as unknown as Parameters<LightningNode['sendPaymentToRoute']>[0],
		paymentHash,
		40,
		paymentSecret
	);
}

/** A forwarded payment A to the wallet over B: B's fee and delta paid. */
export function hopsToWallet(
	w: IWorld,
	wallet: Wallet,
	amountMsat: bigint,
	shortfall: { fee?: bigint; delta?: number } = {}
): IHop[] {
	const l = wallet === 'C' ? w.F : w.G;
	return [
		hop(
			w.B,
			w.abAlias('A'),
			amountMsat + feeOf(amountMsat) - (shortfall.fee ?? 0n),
			40 + B_POLICY.cltvDelta - (shortfall.delta ?? 0)
		),
		hop(w.nodes[wallet], l.alias.B, amountMsat, 40)
	];
}

/** A forwarded payment from a wallet to A over B, out over A-B. */
export function hopsFromWallet(
	w: IWorld,
	wallet: Wallet,
	amountMsat: bigint
): IHop[] {
	const l = wallet === 'C' ? w.F : w.G;
	return [
		hop(
			w.B,
			l.alias[wallet],
			amountMsat + feeOf(amountMsat),
			40 + B_POLICY.cltvDelta
		),
		hop(w.A, w.abAlias('B'), amountMsat, 40)
	];
}

/** B's node identity key in a world with this tag. */
export function nodeKeyOf(tag: string, n: Name): Buffer {
	const seeds: Record<Name, number> = { A: 1, B: 2, C: 3, D: 4 };
	return makeNodeConfig(tag, seeds[n]).nodePrivateKey;
}

/** Wrap B's recovery commits: `decide` may refuse one by returning an error. */
export function commitsOf(
	node: LightningNode,
	decide?: (types: string[]) => Error | undefined
): string[][] {
	const seen: string[][] = [];
	const recovery = (
		node as unknown as {
			recovery: {
				commit: (input: { mutations: Array<{ type: string }> }) => unknown;
			};
		}
	).recovery;
	const commit = recovery.commit.bind(recovery);
	recovery.commit = (input): unknown => {
		const types = input.mutations.map((m) => m.type);
		seen.push(types);
		const refusal = decide?.(types);
		if (refusal) return { committed: false, error: refusal, released: [] };
		return commit(input);
	};
	return seen;
}

/** A storage handle for reads while B runs. */
export function inspect(w: IWorld): IStorageBackend & SqliteStorage {
	return w.storage();
}
