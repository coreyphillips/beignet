/**
 * #2187 Step 7, 7c (contract section 9 with v1.1): what the funding-late
 * tests share. A restarted channel of the private splice profile whose
 * first reestablish runs before its live funding is verified
 * (`profileNodePair`'s `fundingLate`), read through the narrow casts the
 * other helpers use. Every member is opt-in.
 */
import { expect } from 'chai';
import type { ChannelManager } from '../../../src/lightning/channel/channel-manager';
import type { LightningNode } from '../../../src/lightning/node/lightning-node';
import { pendingOf } from './asset-payments-outbox';
import { QUOTE, type IProfileForwardWorld } from './asset-payments-forward';

/** A session of the update transport, as these tests read it. */
export interface ISessionView {
	waitingForFunding?: boolean;
	completed?: boolean;
}
/** The manager's update transport, as these tests reach it. */
export interface ITransportView {
	sessions: Map<string, ISessionView>;
	outboxed: Set<string>;
	replacing: Set<string>;
	fundingVerified?(id: string): void;
	channel(id: string): unknown;
	replace(id: string, p: unknown, current: () => boolean): Promise<void>;
}
/** The manager's update transport. */
export const transportOf = (m: ChannelManager): ITransportView =>
	(m as unknown as { assetUpdates: ITransportView }).assetUpdates;
/** The node's channels awaiting their first restore dispatch. */
export const awaitingOf = (node: LightningNode): string[] => [
	...(node as unknown as { profileAwaitingRestore: Set<string> })
		.profileAwaitingRestore
];
/** Whether the manager holds `id` until its funding is verified (7c, 1.1). */
export const waitingOf = (m: ChannelManager, id: string): boolean | string => {
	const set = (m as unknown as { assetPaymentsAwaitingFunding?: Set<string> })
		.assetPaymentsAwaitingFunding;
	return set ? set.has(id) : 'not implemented: assetPaymentsAwaitingFunding';
};
/** The first 8 hex digits. */
export const hex8 = (b: Buffer): string => b.toString('hex').slice(0, 8);

/**
 * The manager's other verification triggers held (#2187 Step 7, 7c, 1.4):
 * the chain's funding reports and the coordinator's lock retry answer
 * nothing, so only a reestablish can emit. Returns the call that puts them
 * back.
 */
export function holdOtherTriggers(m: ChannelManager): () => void {
	const own = m as unknown as Record<string, unknown>;
	const names = [
		'observeAssetOpeningAnchor',
		'observeFinalFunding',
		'handleFundingConfirmed'
	];
	for (const k of names) own[k] = (): void => undefined;
	own.retryAssetSpliceLocks = (): Promise<void> => Promise.resolve();
	return (): void => {
		for (const k of [...names, 'retryAssetSpliceLocks']) delete own[k];
	};
}

/** Count each build's channel:restore-ready, from the moment it is built. */
export function readyCounter(): {
	ready: string[];
	onBuilt: (node: LightningNode) => void;
} {
	const ready: string[] = [];
	return {
		ready,
		onBuilt: (node: LightningNode): void => {
			node
				.getChannelManager()
				.on('channel:restore-ready', (id: Buffer): void => {
					ready.push(hex8(id));
				});
		}
	};
}

/**
 * L1's set-up: F paid once through B over the profile, then a second add
 * admitted to B's outbox and a crash of B before it is sent, B's funding
 * held; returns the second add's hash and its id in the outbox.
 */
export async function outboxAtCrash(
	w: IProfileForwardWorld,
	onBuilt: (node: LightningNode) => void
): Promise<{ hash: Buffer; id: bigint }> {
	const first = w.invoice();
	w.lane.add({
		scid: QUOTE,
		hash: first.paymentHash,
		secret: first.paymentSecret
	});
	await w.settle();
	await w.settle();
	expect(w.lane.fulfilled.length, 'the first forward').to.equal(1);
	const inv = w.invoice();
	const id = w.nextId();
	w.lane.add({ scid: QUOTE, hash: inv.paymentHash, secret: inv.paymentSecret });
	expect(pendingOf(w.B.store, w.p.id)).to.deep.equal([`add ${id}`]);
	await w.crash({ connect: false, fundingLate: true, onBuilt });
	await w.reconnect();
	return { hash: inv.paymentHash, id };
}

/** The forward's state at B (`forwardState`). */
export interface IForwardState {
	/** B's transport has a session of the profile channel. */
	session: boolean;
	outboxed: boolean;
	/** B's outbox's pending changes. */
	pending: string[];
	/** F's fulfils so far. */
	fulfilled: number;
	/** C's receipts of `hash`. */
	paid: number;
}
/** The forward's state at B: the session, the outbox and F's fulfils. */
export function forwardState(
	w: IProfileForwardWorld,
	hash: Buffer
): IForwardState {
	const t = transportOf(w.B.manager);
	return {
		session: t.sessions.has(w.p.id),
		outboxed: t.outboxed.has(w.p.id),
		pending: pendingOf(w.B.store, w.p.id),
		fulfilled: w.lane.fulfilled.length,
		paid: w.pair.received[w.C.side].filter((h) => h === hex8(hash)).length
	};
}
