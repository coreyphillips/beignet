/**
 * An asset channel with as many payments as the protocol lets one side offer.
 * The pair of the other helpers takes 20 from a side; here both sides keep 83
 * as what the channel was opened with, and each host takes as many. Without
 * `curveOnce` a round of 83 takes most of a minute.
 */
import type { Transaction } from 'bitcoinjs-lib';
import type { LightningNode } from '../../../src/lightning/node/lightning-node';
import type { ICreateInvoiceResult } from '../../../src/lightning/node/types';
import { assetUpdateHistory } from '../../../src/lightning/storage/asset-update-history';
import { SqliteStorage } from '../../../src/lightning/storage/sqlite-storage';
import { payInvoice } from './asset-payments-node';
import {
	children,
	claimFee,
	paid,
	raiseWorld,
	type IRaiseWorld
} from './asset-payments-raise';
import { outpointOf, payBalances } from './asset-payments-sponsor';
import type { Scratch } from './channel-type-pairs';
import { records } from './final-network';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
type States = ReturnType<typeof assetUpdateHistory>['states'];

const MOST = 83;
const ASSET = '4c'.repeat(32);

/** `node` takes 83 payments from its peer, by channel and by host. */
function takeMany(node: LightningNode, seen: WeakSet<object>): void {
	const { storage: store, channelManager, auxiliaryChannels } = node as Any;
	(node as Any).auxiliaryChannels = { ...auxiliaryChannels, maxHtlcs: MOST };
	channelManager.config.auxiliaryChannels.maxHtlcs = MOST;
	if (seen.has(store)) return;
	seen.add(store);
	const wide = (limits: Any): Any => ({
		...limits,
		maxAcceptedHtlcs: MOST,
		maxHtlcValueInFlightMsat: '1000000000'
	});
	const widen = (session: Any): Any =>
		session?.updateLimits
			? {
					...session,
					updateLimits: {
						local: wide(session.updateLimits.local),
						remote: wide(session.updateLimits.remote)
					}
			  }
			: session;
	// On the store itself, which outlives the view of it that a node closes.
	const { loadFinalOpeningSession, loadFinalDaemonOpening } =
		SqliteStorage.prototype;
	store.loadFinalOpeningSession = function (this: Any, id: string): Any {
		return widen(loadFinalOpeningSession.call(this, id));
	};
	store.loadFinalDaemonOpening = function (this: Any, id: string): Any {
		const got = loadFinalDaemonOpening.call(this, id);
		return got && { ...got, session: widen(got.session) };
	};
}

/**
 * `raiseWorld` with room for the crowd, also after a restart. Each host pays
 * its own balances.
 */
export async function crowdWorld(
	s: Scratch,
	coins: { S?: number[]; R?: number[] }
): Promise<IRaiseWorld> {
	const seen = new WeakSet<object>();
	const c = await raiseWorld(s, {
		generation: 6,
		coins,
		beforeRestore: (node) => takeMany(node, seen)
	});
	payBalances(c);
	return c;
}

/** Side `i` keeps to mainnet's rules from now on, its node too, which reads this once. */
export function keepRules(c: IRaiseWorld, i: 0 | 1): void {
	records().turnOnMainnetRules(c.store(i));
	(c.node(i) as Any).finalRules = true;
}

/** Side `from` sends the other `sats` with `units`, held there, for `cltvDelta` blocks. */
export function offer(
	c: IRaiseWorld,
	from: 0 | 1,
	sats: number,
	units: bigint,
	cltvDelta = 144
): ICreateInvoiceResult {
	const [sender, receiver] =
		from === c.S ? [c.w.sender, c.w.receiver] : [c.w.receiver, c.w.sender];
	const invoice = receiver.node.createInvoice({
		amountMsat: 5000n,
		description: 'crowd',
		hold: true
	});
	payInvoice({ ...c.w, sender, receiver }, invoice, {
		wireAmountMsat: BigInt(sats) * 1000n,
		allocations: [{ assetId: ASSET, units }],
		cltvDelta
	});
	return invoice;
}

/** The states of the channel that side `i` has on record. */
export const statesOf = (c: IRaiseWorld, i: 0 | 1): States =>
	assetUpdateHistory(c.store(i), c.w.p.id).states;

/** The outputs of `tx` that hold `sats`. */
export const outputsOf = (tx: Transaction, sats: number): number[] =>
	tx.outs.flatMap(({ value }, n) => (value === sats ? [n] : []));

/**
 * What side `i`'s coins pay for each output of `parent`, with the children of
 * its claim: undefined where it sent none, and 0 for one that pays for itself.
 */
export function coinsPaid(
	c: IRaiseWorld,
	i: 0 | 1,
	parent: Transaction
): (number | undefined)[] {
	return parent.outs.map((_, n) => {
		const claim = c.spends(i, outpointOf(parent, n)).at(-1);
		if (!claim || claim.ins.length < 2) return claim && 0;
		const child = children(c, i, claim).at(-1);
		return claimFee(c, i, claim) + (child ? paid(c, i, child) : 0);
	});
}

export const sumOf = (all: readonly (number | undefined)[]): number =>
	all.reduce((a: number, b): number => a + (b ?? 0), 0);
