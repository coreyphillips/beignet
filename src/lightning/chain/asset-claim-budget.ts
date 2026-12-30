/**
 * Under mainnet's rules, what the fee wallet's coins pay for the way out of an
 * asset channel. The numbers are the network's (`assetFeeCaps`), and what is
 * spent is read from the channel's `output-claim` records alone, so a restart
 * changes neither.
 */
import { Transaction } from 'bitcoinjs-lib';
import type { IFinalOpeningRuntime } from '../channel/final-opening-runtime';
import { finalBranchReaders } from '../storage/final-branch-readers';
import { finalNetworkOf } from '../storage/final-wallet-network';
import { ASSET_HTLC_CHANGE_OUTPUT } from './asset-htlc-bitcoin';
import {
	assetAnchorChildKey,
	assetHtlcGeneration,
	assetHtlcSelectionKey
} from './asset-htlc-claims';
import { assetHtlcChildKey } from './claim-raise';

interface IClaimCost {
	/** The output of the commitment that it is for, or the commitment's txid for its own child. */
	payment: string;
	/** The output that it spends. */
	at: string;
	/** With the last of its children, in sats. */
	cost: number;
}

const idOf = (input: { hash: Buffer }): string =>
	Buffer.from(input.hash).reverse().toString('hex');
const outpointOf = (input: { hash: Buffer; index: number }): string =>
	idOf(input) + ':' + input.index;

export class AssetClaimBudget {
	/** The payments that the wallet's coins claim, by their output, in that order. */
	first: readonly string[] = [];
	/** A record is never changed, so each is read once. */
	private readonly records = new Map<string, Transaction>();

	constructor(
		private readonly storage: IFinalOpeningRuntime['storage'],
		private readonly id: string,
		/** The commitment, by its txid. */
		private readonly commitment: string,
		/** How many payments are open in it. */
		private readonly payments: number,
		/** Whether the peer has revoked it. */
		private readonly revoked: boolean
	) {}

	/**
	 * The most that a claim pays with its children, in sats. It is for the
	 * `payment` with this output of the commitment and spends `at`, that output
	 * or the one a second-level transaction made of it. The commitment's own
	 * child goes by the commitment's txid.
	 */
	most(payment: string, at = payment): number {
		const caps = finalNetworkOf(this.storage).assetFeeCaps ?? {
			claim: 0,
			payment: 0,
			channel: 0
		};
		const sum = Math.min(
			caps.claim + this.payments * caps.payment,
			caps.channel
		);
		// Each finds its part, however late its claim comes. A channel opened
		// before these rules can hold more payments than the sum has parts.
		const kept = new Map(
			this.first
				.slice(0, Math.floor((sum - caps.claim) / caps.payment))
				.filter((key) => key !== payment)
				.map((key) => [key, caps.payment])
		);
		const spent = new Map<string, number>();
		for (const c of this.costs()) {
			// Only one commitment can confirm, so a claim on another costs nothing.
			if (!c.payment.startsWith(this.commitment)) continue;
			const others = spent.get(c.payment) ?? 0;
			// Only one of a revoked output's two claims can confirm.
			if (!this.revoked) {
				if (c.at !== at) spent.set(c.payment, others + c.cost);
			} else if (c.payment !== payment)
				spent.set(c.payment, Math.max(others, c.cost));
		}
		let left = sum;
		for (const key of new Set([...spent.keys(), ...kept.keys()]))
			left -= Math.max(spent.get(key) ?? 0, kept.get(key) ?? 0);
		return Math.min(caps.claim, left);
	}

	private payoutOf(
		txid: string,
		index: number,
		g: number
	): Transaction | undefined {
		const raw = this.storage.assetOpeningPayout(
			this.id,
			txid,
			undefined,
			index,
			undefined,
			...(g ? [g] : [])
		);
		return raw ? Transaction.fromBuffer(raw) : undefined;
	}

	/**
	 * What the wallet's coins pay, by the records: for each claim that pays more
	 * than the least that a relay takes, and for the commitment's child.
	 */
	private costs(): IClaimCost[] {
		const byKey = this.records;
		const rows = finalBranchReaders(this.storage)?.finalOutputClaimRecords(
			this.id
		);
		for (const { template, raw } of rows ?? [])
			if (!byKey.has(template)) byKey.set(template, Transaction.fromHex(raw));
		/** The coins of `tx` on record from its input `from` on, less `out`. */
		const net = (tx: Transaction, from: number, out: number): number =>
			tx.ins
				.slice(from)
				.reduce(
					(a, x): number => a + (byKey.get(idOf(x))?.outs[x.index].value ?? 0),
					-out
				);
		const lastOf = (key: (n: number) => string): Transaction | undefined => {
			let n = 0;
			while (byKey.has(key(n))) n++;
			return byKey.get(key(n - 1));
		};
		const costs: IClaimCost[] = [];
		for (const [key, tx] of byKey) {
			const input = tx.ins[0];
			// A coin's previous transaction is keyed by its own txid.
			if (!input || key === tx.getId() || tx.ins.length < 2) continue;
			const txid = idOf(input),
				g = assetHtlcGeneration(byKey, txid, input.index);
			const template = tx.clone();
			template.ins.length = template.outs.length = 1;
			if (
				key !== assetHtlcSelectionKey(txid, input.index, g) &&
				(g > 0 || key !== template.getId())
			)
				continue;
			const payout = this.payoutOf(txid, input.index, g) ?? tx;
			if (payout.ins.length < 2) continue;
			const change = tx.outs[ASSET_HTLC_CHANGE_OUTPUT]?.value ?? 0;
			const child = lastOf((n) => assetHtlcChildKey(payout.getId(), n));
			// A second-level transaction makes output n of its input n.
			const second =
				txid === this.commitment
					? undefined
					: byKey.get(txid)?.ins[input.index];
			const cost =
				net(tx, 1, change) +
				(child ? change + net(child, 1, child.outs[0].value) : 0);
			// At 1 sat/vB it goes whatever is left, so it takes nothing of a part.
			// A signature can come out shorter than the one that is paid for.
			if (!child && cost < 1.1 * payout.virtualSize()) continue;
			costs.push({
				payment: outpointOf(second ?? input),
				at: outpointOf(input),
				cost
			});
		}
		const { commitment } = this;
		const child = lastOf((n) => assetAnchorChildKey(commitment, n));
		if (child)
			costs.push({
				payment: commitment,
				at: commitment,
				cost: net(child, 0, child.outs[0].value)
			});
		return costs;
	}
}
