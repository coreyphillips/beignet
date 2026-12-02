/**
 * The conflict exchange of a released asset conversion (#2151 Step 6b).
 *
 * A released candidate spends coins of both peers. Once one of its own
 * (non-shared) inputs is spent elsewhere and that spend is
 * `SPLICE_CONFLICT_DEPTH` deep, the candidate can never confirm. Each side
 * then agrees with its peer through `splice_conflict` and
 * `splice_conflict_ack` (custom subtypes 64 and 65), on the released channel
 * itself and with no `stfu`: the released quiet already refuses every update
 * on both sides (Q5). Each side reverts through the manager's revert hook
 * (#2151 Step 6a), whose `conversion-reverted` row is the commit point.
 *
 * The chain is reached through a port the node attaches to its manager,
 * kept on a non-enumerable symbol, so neither the manager's config, its
 * events nor the API snapshot change. This module is not in the barrel.
 */
import type { ChannelManager } from './channel-manager';

/** One input watch: the coin's outpoint (txid in display order), its script and its index in the candidate. */
export interface IConversionInputWatch {
	txid: string;
	vout: number;
	script: Buffer;
	inputIndex: number;
}

/** What `verify` answers: the chain watcher's `verifySpliceInputConflict`. */
export type ConversionConflictCheck = {
	inputIndex: number;
	height: number;
	depth: number;
} | null;

/**
 * The chain port (section 1): the node's chain watcher, attached with
 * `attachConversionChain`. With no port there are no watches, no verdicts,
 * and a receiver answers `noChain`.
 */
export interface IConversionChain {
	/** Watch one of the candidate's own inputs for a spend elsewhere. */
	watch(id: string, candidate: string, input: IConversionInputWatch): void;
	/** Drop the candidate's input watches. */
	unwatch(id: string, candidate: string): void;
	/** Check a named conflict against our own chain view; a throw is a transport failure. */
	verify(
		unsigned: string,
		conflictTxid: string,
		sharedIndex: number
	): Promise<ConversionConflictCheck>;
	/** The node's structured log, for what the exchange logs and does not report. */
	log?(action: string, data: Record<string, unknown>): void;
}

/** The handle `attachConversionChain` returns: the chain watcher's verdicts enter here. */
export interface IConversionChainHandle {
	verdict(
		id: string,
		candidate: string,
		conflictTxid: string,
		inputIndex: number,
		height: number
	): void;
}

/** What a manager holds under the symbol: the port, and the exchange the handle feeds. */
interface IConversionChainSlot {
	chain?: IConversionChain;
	exchange?: IConversionChainHandle;
}

/**
 * Non-enumerable and private to this module, as the branch readers' key is,
 * so only this module's importers reach the port.
 */
const slotKey = Symbol('asset-conversion-chain');

function slotOf(cm: ChannelManager): IConversionChainSlot {
	const holder = cm as unknown as { [slotKey]?: IConversionChainSlot };
	const known = holder[slotKey];
	if (known) return known;
	const slot: IConversionChainSlot = {};
	Object.defineProperty(cm, slotKey, {
		value: slot,
		enumerable: false,
		configurable: true
	});
	return slot;
}

/**
 * Attach the node's chain port to its manager (section 1, v1.1 item 5).
 * The handle passes the watcher's verdicts to the manager's exchange, read
 * when each verdict arrives, so the order of the two does not matter.
 */
export function attachConversionChain(
	cm: ChannelManager,
	chain: IConversionChain
): IConversionChainHandle {
	const slot = slotOf(cm);
	slot.chain = chain;
	return {
		verdict: (id, candidate, conflictTxid, inputIndex, height): void =>
			slot.exchange?.verdict(id, candidate, conflictTxid, inputIndex, height)
	};
}

/** The manager's exchange, which the handle feeds. */
export function bindConversionConflict(
	cm: ChannelManager,
	exchange: IConversionChainHandle
): void {
	slotOf(cm).exchange = exchange;
}

/** The manager's chain port, if one is attached. */
export function conversionChainOf(
	cm: ChannelManager
): IConversionChain | undefined {
	return (cm as unknown as { [slotKey]?: IConversionChainSlot })[slotKey]
		?.chain;
}
