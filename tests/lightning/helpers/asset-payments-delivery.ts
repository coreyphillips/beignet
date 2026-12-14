/**
 * #2187 Step 3b2: helpers for the delivery of each round's committed
 * changes to the payment layer and to the host, on the private splice
 * profile (contract section 15 with v1.1).
 *
 * The step's readers are reached by name through narrow casts that fail at
 * run time with "not implemented: <name>", so these tests load and fail
 * cleanly on a build without them. Texts are literals in the tests.
 */
import type { ChannelManager } from '../../../src/lightning/channel/channel-manager';
import type { SqliteStorage } from '../../../src/lightning/storage/sqlite-storage';
import { outcomeText } from './asset-payments-outbox';

/** Fail cleanly where the build lacks a member of the step. */
function missing(name: string): never {
	throw new Error('not implemented: ' + name);
}

type Module = Record<string, unknown>;
/** The outbox's storage module (section 1), or nothing on a build without it. */
function outboxModule(): Module {
	try {
		// eslint-disable-next-line @typescript-eslint/no-require-imports
		return require('../../../src/lightning/storage/asset-update-outbox') as Module;
	} catch {
		return {};
	}
}
function reader<T>(name: string): T {
	const fn = outboxModule()[name];
	if (typeof fn !== 'function') missing(name);
	return fn as T;
}

/** What `assetUpdateDeliveries` gives (section 1), as these tests read it. */
export interface IDeliveriesView {
	/** The height of the payment stream's start, if written. */
	start?: bigint;
	/** The height of the host stream's start, if written. */
	outcomeStart?: bigint;
	/** The payment stream's deliveries not yet acked. */
	payments: unknown[];
	/** The host stream's outcomes not yet acked. */
	outcomes: unknown[];
}
/** `assetUpdateDeliveries` (section 1): the two streams of a channel. */
export function deliveriesOf(
	store: SqliteStorage,
	id: string
): IDeliveriesView {
	return reader<(s: SqliteStorage, i: string) => IDeliveriesView>(
		'assetUpdateDeliveries'
	)(store, id);
}
/** `assetUpdateFulfilUndelivered` (section 8). */
export function fulfilUndeliveredOf(
	store: SqliteStorage,
	id: string,
	htlcId: bigint
): boolean {
	return reader<(s: SqliteStorage, i: string, h: bigint) => boolean>(
		'assetUpdateFulfilUndelivered'
	)(store, id, htlcId);
}
/** What `assetUpdateReceivedHtlc` gives (section 1), as these tests read it. */
export interface IReceivedView {
	id: bigint;
	amountMsat: bigint;
	paymentHash: Buffer;
	cltvExpiry: number;
	allocations: readonly { assetId: string; units: bigint }[];
	onion?: Buffer;
	hostRecord?: Buffer;
}
/** `assetUpdateReceivedHtlc` (section 1), the profile twin of `finalReceivedHtlc`. */
export function receivedHtlcOf(
	store: SqliteStorage,
	id: string,
	htlcId: bigint
): IReceivedView | undefined {
	return reader<
		(s: SqliteStorage, i: string, h: bigint) => IReceivedView | undefined
	>('assetUpdateReceivedHtlc')(store, id, htlcId);
}
/** The storage module itself, so a test can stub `assetUpdateDeliveries`. */
export function outboxModuleOf(): Module {
	const m = outboxModule();
	if (typeof m.assetUpdateDeliveries !== 'function')
		missing('assetUpdateDeliveries');
	return m;
}

/**
 * The delivery records of a store's journal, as text: "start <h>",
 * "start <h> outcomes", "ack <h>/<i>" and "ack <h>/<i> outcomes". The
 * never-offered acks (3b1's, with `closed`) are left out.
 */
export function deliveryRecordsOf(store: SqliteStorage, id: string): string[] {
	return store
		.readAssetSpliceJournal<{
			kind: string;
			height?: string;
			index?: number;
			stream?: string;
			closed?: number;
		}>(id)
		.records.filter(
			(r) =>
				r.kind === 'asset-update-delivery-start' ||
				(r.kind === 'asset-update-delivered' && r.closed === undefined)
		)
		.map(
			(r) =>
				(r.kind === 'asset-update-delivery-start'
					? `start ${String(r.height)}`
					: `ack ${String(r.height)}/${String(r.index)}`) +
				(r.stream ? ' ' + r.stream : '')
		);
}

const hex8 = (b: unknown): string =>
	Buffer.isBuffer(b) ? b.toString('hex').slice(0, 8) : String(b);
type On = (event: string, f: (...args: unknown[]) => void) => void;
/**
 * Each delivery a manager emits, as text ("forwarded <id> <msat> <hash8>",
 * "fulfilled <id> <preimage8>", "failed <id> <bytes>" or "malformed <id>
 * <sha8> <code>"), into `into`. While `down()` answers true the listener
 * throws "listener down" instead.
 */
export function deliveryEvents(
	m: ChannelManager,
	into: string[],
	down?: () => boolean
): void {
	const on = (m as unknown as { on: On }).on.bind(m) as On;
	const guard = (): void => {
		if (down?.()) throw new Error('listener down');
	};
	on('htlc:forwarded', (_c, id, msat, hash): void => {
		guard();
		into.push(`forwarded ${String(id)} ${String(msat)} ${hex8(hash)}`);
	});
	on('htlc:fulfilled', (_c, id, preimage): void => {
		guard();
		into.push(`fulfilled ${String(id)} ${hex8(preimage)}`);
	});
	on('htlc:failed', (_c, id, reason, code): void => {
		guard();
		into.push(
			code === undefined
				? `failed ${String(id)} ${(reason as Buffer).length}`
				: `malformed ${String(id)} ${hex8(reason)} ${String(code)}`
		);
	});
}

/**
 * Give manager m's host an `onHtlcResolved` (read live, as the manager reads
 * it) that records each outcome as `outcomeText`, then " no state" when the
 * context has none, and the channel's and peer's first four bytes. While
 * `down()` answers true it throws "host down" instead.
 */
export function hostOutcomes(
	m: ChannelManager,
	into: string[],
	down?: () => boolean
): void {
	const config = (
		m as unknown as {
			config: { auxiliaryChannels?: Record<string, unknown> };
		}
	).config;
	config.auxiliaryChannels!.onHtlcResolved = (
		c: Record<string, unknown>
	): void => {
		if (down?.()) throw new Error('host down');
		into.push(
			outcomeText(c) +
				(c.state === undefined ? ' no state' : ' state') +
				' ' +
				hex8(c.channelId) +
				' ' +
				String(c.peerPubkey).slice(0, 8)
		);
	};
}
