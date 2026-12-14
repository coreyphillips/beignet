/**
 * #2187 Step 6c2 (contract section 10 with v1.1): helpers for the sponsor
 * refusals, the renewal at a settle or forward and the conversion's two
 * preconditions. Each helper is opt-in: nothing here runs until a test
 * calls it.
 *
 * Members that do not exist yet are reached through `member` and `field`,
 * which fail with "not implemented: <name>". Texts are literals.
 */
import type { Transaction } from 'bitcoinjs-lib';
import type { LightningNode } from '../../../src/lightning/node/lightning-node';
import type { ChannelManager } from '../../../src/lightning/channel/channel-manager';
import { carrierSat, outputOfValue } from './asset-payments-chain';
import {
	expiryOf,
	outpointOf,
	pay,
	type IOutpoint
} from './asset-payments-sponsor';
import type { IHeldWorld } from './asset-payments-held';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

/** Section 5's texts, as literals. */
export const T1 =
	'the sponsor coins ready would not pay to claim it on the chain';
export const T2 =
	'settleHeldHtlc: the sponsor coins ready would not pay to claim the asset HTLCs on the chain; the parts stay held';
export const T3 = (ready: number, needed: number): string =>
	`the sponsor coins ready are ${ready} and the forward would leave the node needing ${needed}`;
export const T4 = 'the sponsor coins could not be read: ';
export const T5 = 'Asset conversion requires no asset update round in progress';
export const T6 =
	'Asset conversion requires no settle or fail owed upstream for a forward over the channel';
/** The overlay's texts at the base, as literals. */
export const OVERLAY_T1 =
	'the fee coins ready would not pay to claim it on the chain';
export const OVERLAY_T2 =
	'settleHeldHtlc: the fee coins ready would not pay to claim the asset HTLCs on the chain; the parts stay held';
/** BOLT 4's codes. */
export const TEMPORARY_NODE_FAILURE = 0x2000 | 2;
export const TEMPORARY_CHANNEL_FAILURE = 0x1000 | 7;

/** A member that does not exist yet fails here, by name. */
export function member<T>(target: object, name: string): T {
	const found = (target as Any)?.[name];
	if (typeof found !== 'function') throw new Error('not implemented: ' + name);
	return found.bind(target) as T;
}

/** A field that does not exist yet fails here, by name. */
export function field<T>(target: object, name: string): T {
	const found = (target as Any)?.[name];
	if (found === undefined) throw new Error('not implemented: ' + name);
	return found as T;
}

/** The node's provider (the stand-in or the wallet's) answers `n` sponsor coins ready. */
export function readyAt(node: LightningNode, n: number): void {
	const provider = (node as Any).fundingProvider;
	if (!provider) throw new Error('readyAt: the node has no provider');
	provider.sponsorCoinsReady = (): number => n;
}

/** The node's host's `requireFeeCoinsToSettle`. */
export function option(node: LightningNode, on: boolean): void {
	(node as Any).auxiliaryChannels.requireFeeCoinsToSettle = on;
}

/** The reasons of the node's `action` logs from now on, in order. */
export function declined(
	node: LightningNode,
	action: 'asset_settle_declined' | 'asset_forward_declined'
): string[] {
	const reasons: string[] = [];
	const n = node as Any;
	const emit = n.emitStructuredLog.bind(node);
	n.emitStructuredLog = (
		category: string,
		a: string,
		data: Record<string, unknown>
	): unknown => {
		if (a === action) reasons.push(String(data?.reason));
		return emit(category, a, data);
	};
	return reasons;
}

/** The node's sponsor status reads from now on. */
export function statusReads(node: LightningNode): { count: number } {
	const reads = { count: 0 };
	const n = node as Any;
	const read = n.getFinalSponsorStatus.bind(node);
	n.getFinalSponsorStatus = (): unknown => {
		reads.count++;
		return read();
	};
	return reads;
}

/**
 * A spy on the node's provider's `renewFinalOpeningPledges` and its
 * manager's `fulfillHtlc`, in call order: "renew <at()>" and
 * "fulfil <htlcId>". A provider without the method gets one that resolves.
 */
export function renewals(node: LightningNode, at?: () => string): string[] {
	const order: string[] = [];
	const n = node as Any;
	const provider = n.fundingProvider;
	const renew = provider.renewFinalOpeningPledges?.bind(provider);
	provider.renewFinalOpeningPledges = (): Promise<void> => {
		order.push('renew' + (at ? ' ' + at() : ''));
		return renew ? renew() : Promise.resolve();
	};
	const manager = n.channelManager;
	const fulfill = manager.fulfillHtlc.bind(manager);
	manager.fulfillHtlc = (...a: unknown[]): unknown => {
		order.push('fulfil ' + String(a[1]));
		return fulfill(...a);
	};
	return order;
}

/** The renewals of an order. */
export const renewsOf = (order: string[]): string[] =>
	order.filter((x) => x.startsWith('renew'));

/** The manager's owed read, which the node writes (3.3). */
export const owedOf = (manager: ChannelManager): ((id: string) => boolean) =>
	field<(id: string) => boolean>(manager, 'conversionForwardOwed');

/** Set the manager's owed read, as the node does (3.3). */
export function owe(
	manager: ChannelManager,
	owed: (id: string) => boolean
): void {
	(manager as Any).conversionForwardOwed = owed;
}

/** The manager's conversion hold (3.2). */
export const holdOf = (
	manager: ChannelManager
): ((id: string) => string | undefined) =>
	member<(id: string) => string | undefined>(manager, 'conversionPaymentsHold');

/**
 * Each answer of the manager's conversion hold from now on; fails with
 * "not implemented: conversionPaymentsHold" where it does not exist.
 */
export function holdAnswers(manager: ChannelManager): (string | undefined)[] {
	const answers: (string | undefined)[] = [];
	const own = holdOf(manager);
	(manager as Any).conversionPaymentsHold = (
		id: string
	): string | undefined => {
		const answer = own(id);
		answers.push(answer);
		return answer;
	};
	return answers;
}

/**
 * 6c1's S5 world to h: S pays R HTLC 0 (expiry E), R decides it and S's
 * host refuses the fulfil; R's own commitment mined at h, its sponsored
 * second-level success in R's mempool.
 */
export async function ownSpend(c: IHeldWorld): Promise<{
	h: number;
	at: IOutpoint;
	spend: Transaction;
	E: number;
}> {
	const R = c.R;
	c.refuseFulfils(R);
	await pay(c, 0);
	const E = expiryOf(c, 0);
	const parent = c.exit(R);
	const at = outpointOf(parent, outputOfValue(parent, carrierSat(0)));
	const h = await c.mine(parent);
	const sent = c.spends(R, at);
	if (!sent.length)
		throw new Error(
			'ownSpend: no second-level spend at h; ' + c.w.nodeErrors[R].join('; ')
		);
	return { h, at, spend: sent[sent.length - 1], E };
}
