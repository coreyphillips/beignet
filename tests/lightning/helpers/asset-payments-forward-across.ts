/**
 * #2187 Step 5b2: helpers for forwards between two channels of the private
 * splice profile (contract section 11 with v1.1).
 *
 * `acrossWorld` is the contract's probe 5b2-1 world: 5b1's
 * `profileForwardWorld` (helpers/asset-payments-forward.ts) whose forwarder
 * B holds a second live channel of the profile, ch2, to a peer D. B's store
 * takes the second opening before any node is built (B the left device at
 * channel key index 3, D a fresh device). A payments pair over B's and D's
 * stores then gives D's bare manager; the pair's own B manager is silenced,
 * and on every build B's node manager routes by peer to the two links and
 * observes ch2's funding. It lives in its own file, as the forward helper
 * is past 900 lines; the forward helper only passes the pair's
 * `afterTypePair` and `onBuild` through.
 *
 * Step 5b2 adds no member, so nothing here is reached by a cast that can be
 * missing. Texts are literals in the tests.
 */
import { mnemonicToSeedSync } from 'bip39';
import type { ChannelManager } from '../../../src/lightning/channel/channel-manager';
import type { ChannelResult } from '../../../src/lightning/channel/types';
import { bip32RootFromSeed } from '../../../src/lightning/keys/wallet-keys';
import { createFailureMessage } from '../../../src/lightning/onion/failures';
import type { SqliteStorage } from '../../../src/lightning/storage/sqlite-storage';
import type { Scratch } from './channel-type-pairs';
import {
	PAIR_HEIGHT,
	conversionPair,
	type IConversionPair
} from './conversion-managers';
import { settleLong } from './conversion-two-exits';
import {
	setupAssetSpliceProofs,
	type AssetSpliceDevice
} from './asset-splice-proof-release';
import { boundParticipant } from './final-opening-signing';
import { ASSET } from './asset-payments-round';
import { nextIdOf } from './asset-payments-outbox';
import { receivedOf, type IComeBackOptions } from './asset-payments-node';
import {
	PAYEE_FAILURE,
	profileForwardWorld,
	type IProfileForwardWorld,
	type IProfileForwardWorldOptions
} from './asset-payments-forward';

/**
 * The carrier of B's add over ch2. Section 11's 900,000 msat is under the
 * fixture's larger dust limit (1,000 sats), which the admission refuses.
 */
export const OUT_CARRIER = 1_200_000n;

/** A peer manager stub that takes everything and answers nothing. */
const SINK = {
	sendToPeer: (): void => undefined,
	getPeer: (): undefined => undefined,
	recyclePeer: (): void => undefined,
	disconnectPeer: (): void => undefined
};

/** B's second channel of the profile, ch2, to D (`w.second`). */
export interface ISecond {
	/** ch2's hex id. */
	id: string;
	channelId: Buffer;
	/** D's node id. */
	peer: string;
	/** The payments pair over B's and D's stores (its side 0 is B's node manager). */
	p: IConversionPair;
	/** D's bare manager. */
	readonly D: ChannelManager;
	/** B's local alias of ch2. */
	alias(): Buffer;
	/** ch2's next local id at B. */
	nextId(): bigint;
	/**
	 * B's host's default answer toward ch2: 6 units of ASSET, HOST_RECORD and
	 * a carrier of OUT_CARRIER, so the legs never read alike; a quote names
	 * ch2 and D. `x` is spread into outgoingHtlc.
	 */
	terms(r: Record<string, unknown>, x?: Record<string, unknown>): unknown;
	/** D fulfils `id` over ch2. */
	fulfil(id: bigint, preimage: Buffer): ChannelResult;
	/** D fails `id` under D's shared secret of C's onion (`cAdd` keeps it). */
	fail(id: bigint, code?: number): ChannelResult;
	/** ch2's link goes down (both sides see a disconnect). */
	cut(): void;
	/** ch2's link comes back, and the world settles. */
	reconnect(): Promise<void>;
}
export interface IAcrossWorld extends IProfileForwardWorld {
	second: ISecond;
	/**
	 * v1.1 MUST-1: the tip moves to `height`, B's node, C's node and D's
	 * manager each take it once with their block work, then all settles.
	 */
	jump(height: number): Promise<void>;
}

/**
 * Probe 5b2-1's world (section 11 with v1.1): call inside
 * `withPaymentsSwitch`, or with it off for a guard. B's host answers
 * `second.terms` by default. `w.settle()` flushes both links, `w.block()`
 * gives D the tip too, and `restart` and `crash` bring D's link back, then
 * C's, unless `connect: false`.
 */
export async function acrossWorld(
	s: Scratch,
	o: IProfileForwardWorldOptions
): Promise<IAcrossWorld> {
	let opening:
		| { id: string; B: SqliteStorage; D: AssetSpliceDevice }
		| undefined;
	// B's side and its routing, set once the pair over B's and D's stores
	// is built; every later build of B is routed by them.
	const routing: { side?: 0 | 1; route?: (m: ChannelManager) => void } = {};
	const w = (await profileForwardWorld(s, {
		...o,
		afterTypePair: (tp): void => {
			// Probe 5b-1's recipe: B, the left device, at channel key index 3.
			const left = tp.p.f.devices[0];
			const f = setupAssetSpliceProofs(s.dir(), undefined, o.generation, {
				device: {
					...left,
					party: boundParticipant(
						bip32RootFromSeed(mnemonicToSeedSync(left.mnemonic)),
						3,
						tp.bindings[0]
					),
					store: tp.devices[0].store
				},
				keyIndex: 3
			});
			s.closing(() => f.devices[1].store.close());
			f.fundOpening();
			const ready = f.devices.map((d) =>
				d.store.finalOpeningChannelReady(f.id, d.party.root)
			);
			f.devices.forEach((d, i) =>
				d.store.rememberFinalPeerChannelReady(f.id, ready[1 - i])
			);
			opening = { id: f.id, B: tp.devices[0].store, D: f.devices[1] };
		},
		onBuild: (side, _node, m): void => {
			if (routing.route && side === routing.side) routing.route(m);
		}
	})) as IAcrossWorld;
	const B = w.B.side;
	if (!opening || w.B.store !== opening.B)
		throw new Error('acrossWorld: the forwarder is not the left device');
	const d = opening.D;
	const p2 = await conversionPair(s, 'asset', {
		generations: [o.generation, o.generation],
		payments: true,
		existing: {
			id: opening.id,
			stores: [w.B.store, d.store],
			roots: [w.p.roots[B], d.party.root],
			nodeIds: [w.p.nodeIds[B], d.party.binding.nodeId]
		}
	});
	Object.assign(p2.dualFunding[1], {
		assetSplicePaymentsVersion: 1,
		checkAssetUpdate: (): undefined => undefined,
		// #2187 Step 6d (section 5): required for bit 465.
		retireHtlcPayout: (): undefined => undefined
	});
	p2.disconnect();
	const old = p2.managers[0];
	old.removeAllListeners();
	(old as unknown as { peerManager: unknown }).peerManager = SINK;
	old.stopAssetOpenings();
	const Dn = p2.nodeIds[1];
	const Cn = w.p.nodeIds[w.C.side];
	const route = (m: ChannelManager): void => {
		p2.managers[0] = m;
		(m as unknown as { peerManager: unknown }).peerManager = {
			sendToPeer: (peer: string, type: number, payload: Buffer): void =>
				peer === Dn
					? p2.link.push(0, type, payload)
					: w.p.link.push(B, type, payload),
			getPeer: (peer: string): unknown =>
				peer === Dn
					? p2.link.connected
						? { getRemoteInit: () => ({ features: p2.inits[1] }) }
						: undefined
					: peer === Cn && w.p.link.connected
					? { getRemoteInit: () => ({ features: w.p.inits[w.C.side] }) }
					: undefined,
			recyclePeer: (): void => undefined,
			disconnectPeer: (): void => undefined
		};
		m.observeAssetOpeningAnchor(p2.id, true, undefined, PAIR_HEIGHT - 10);
		m.observeFinalFunding(p2.id, p2.fundingTxid, PAIR_HEIGHT - 10, false);
		m.handleFundingConfirmed(p2.channelId, p2.fundingTxid);
	};
	routing.side = B;
	routing.route = route;
	route(w.B.manager);
	p2.managers[1].handleNewBlock(w.tip());
	const settle = async (): Promise<void> => {
		for (let k = 0; k < 4; k++) {
			await settleLong(w.p);
			await settleLong(p2);
		}
	};
	const second: ISecond = {
		id: p2.id,
		channelId: p2.channelId,
		peer: Dn,
		p: p2,
		get D(): ChannelManager {
			return p2.managers[1];
		},
		alias: (): Buffer =>
			(
				w.B.manager as unknown as {
					finalAliases(id: Buffer): { local?: Buffer }[];
				}
			).finalAliases(p2.channelId)[0].local!,
		nextId: (): bigint => nextIdOf(w.B.store, p2.id),
		terms: (r, x = {}): unknown => {
			const t = w.terms(r, {
				wireAmountMsat: OUT_CARRIER,
				allocations: [{ assetId: ASSET, units: 6n }],
				...x
			}) as Record<string, unknown>;
			return r.outgoing
				? t
				: {
						...t,
						outgoingChannel: {
							channelId: Buffer.from(p2.channelId),
							peerPubkey: Dn
						}
				  };
		},
		fulfil: (id: bigint, preimage: Buffer): ChannelResult =>
			p2.managers[1].fulfillHtlc(p2.channelId, id, preimage),
		fail: (id: bigint, code = PAYEE_FAILURE): ChannelResult => {
			const held = receivedOf(p2.managers[1], p2.channelId, id);
			if (!held) throw new Error('second: D holds no such HTLC to fail');
			const secret = w.outLane.secrets.get(held.paymentHash.toString('hex'));
			if (!secret) throw new Error('second: no onion of C for this hash');
			return p2.managers[1].failHtlc(
				p2.channelId,
				id,
				createFailureMessage(secret, code)
			);
		},
		cut: (): void => p2.disconnect(),
		async reconnect(): Promise<void> {
			await p2.reconnect();
			await settle();
		}
	};
	w.second = second;
	w.answer.terms = (r: Record<string, unknown>): unknown => second.terms(r);
	w.settle = settle;
	w.block = async (): Promise<void> => {
		await w.pair.block();
		p2.managers[1].handleNewBlock(w.tip());
		await settle();
	};
	w.jump = async (height: number): Promise<void> => {
		// B's and C's nodes take the height before the pair settles, then D.
		const done = w.pair.jump(height);
		p2.managers[1].handleNewBlock(height);
		await done;
		await settle();
	};
	w.restart = async (x: IComeBackOptions = {}): Promise<void> => {
		p2.disconnect();
		await w.pair.restart(B, { ...x, connect: false });
		if (x.connect === false) return;
		await second.reconnect();
		await w.reconnect();
		await settle();
	};
	w.crash = async (x: IComeBackOptions = {}): Promise<void> => {
		p2.link.lose();
		p2.managers[1].handlePeerDisconnected(p2.nodeIds[0]);
		await w.pair.crash(B, { ...x, connect: false });
		if (x.connect === false) return;
		await second.reconnect();
		await w.reconnect();
		await settle();
	};
	await p2.reconnect();
	await settle();
	return w;
}

/** The delivery starts in B's journal of channel `id` (5b1's G1). */
export const startsOf = (w: IProfileForwardWorld, id: string): number =>
	w.B.store
		.readAssetSpliceJournal<{ kind: string }>(id)
		.records.filter((r) => r.kind === 'asset-update-delivery-start').length;

/** The calls B's store makes of asset_forward keys while `f` runs (5b1's G1, 5a's G1 spies). */
export async function forwardKeyCalls(
	w: IProfileForwardWorld,
	f: () => Promise<unknown>
): Promise<string[]> {
	const into: string[] = [];
	const store = w.B.store as unknown as Record<
		string,
		(...a: unknown[]) => unknown
	>;
	const kept: [string, boolean, unknown][] = [];
	for (const name of [
		'loadMetadataByPrefix',
		'saveMetadata',
		'deleteMetadata'
	]) {
		kept.push([
			name,
			Object.prototype.hasOwnProperty.call(store, name),
			store[name]
		]);
		const call = store[name].bind(w.B.store);
		store[name] = (key: unknown, ...a: unknown[]): unknown => {
			if (String(key).startsWith('asset_forward'))
				into.push(`${name} ${String(key)}`);
			return call(key, ...a);
		};
	}
	try {
		await f();
	} finally {
		for (const [name, has, before] of kept)
			if (has) store[name] = before as never;
			else delete store[name];
	}
	return into;
}

/** C's add's issuances: 7 and 2 units (section 11's values). */
export const TWO = [
	{ assetId: ASSET, units: 7n },
	{ assetId: '4d'.repeat(32), units: 2n }
];
/** temporary_channel_failure. */
export const TCF = 0x1000 | 7;

const json = (v: unknown): string =>
	JSON.stringify(v, (_k, x) =>
		typeof x === 'bigint'
			? String(x)
			: x instanceof Map
			? { map: [...x.entries()] }
			: x && x.type === 'Buffer'
			? 'buf:' + Buffer.from(x.data).toString('hex')
			: x
	);
/** A value as JSON data: bigints, Maps and Buffers as text, key order free. */
export const plain = (v: unknown): unknown => JSON.parse(json(v));
export const hex8 = (b: Buffer): string => b.toString('hex').slice(0, 8);

/** B's reasons of `action` from log `from` on. */
export const reasonsSince = (
	w: IProfileForwardWorld,
	from: number,
	action = 'asset_forward_declined'
): string[] =>
	w.logs
		.slice(from)
		.filter((l) => l.action === action)
		.map((l) => String(l.data.reason));

/** The ends B's host took from `from` on, as "<leg> <outcome> <channel hex8>". */
export const endsText = (w: IProfileForwardWorld, from = 0): string[] =>
	w.ends
		.slice(from)
		.map(
			(e) =>
				`${String(e.leg)} ${String(e.outcome)} ${
					e.channelId ? hex8(e.channelId as Buffer) : '-'
				}`
		);

/** B's logs of `action`, their data. */
export const logsOf = (
	w: IProfileForwardWorld,
	action: string
): Record<string, unknown>[] =>
	w.logs.filter((l) => l.action === action).map((l) => l.data);

/**
 * 5b1's R1 recipe: B's store throws for the payment stream's acks on ch1
 * while `armed`, so a delivered add's ack is not written.
 */
export function failAcks(w: IProfileForwardWorld): {
	armed: boolean;
	thrown: number;
	lift(): void;
} {
	const store = w.B.store as unknown as Record<
		string,
		(...a: unknown[]) => unknown
	>;
	const append = store.appendAssetSpliceEvent.bind(w.B.store);
	const state = {
		armed: true,
		thrown: 0,
		lift(): void {
			delete store.appendAssetSpliceEvent;
		}
	};
	store.appendAssetSpliceEvent = (id: unknown, ...a: unknown[]): unknown => {
		const r = a[1] as
			| { kind?: string; stream?: string; closed?: number }
			| undefined;
		if (
			state.armed &&
			id === w.p.id &&
			r?.kind === 'asset-update-delivered' &&
			r.stream === undefined &&
			r.closed === undefined
		) {
			state.thrown++;
			throw new Error('stop');
		}
		return append(id, ...a);
	};
	return state;
}

/** How often B's node logged C's add `id` received over ch1. */
export const receivedCount = (w: IProfileForwardWorld, id: bigint): number =>
	w.logs.filter(
		(l) =>
			l.action === 'received' &&
			l.data.channelId === w.p.id &&
			l.data.htlcId === String(id)
	).length;
