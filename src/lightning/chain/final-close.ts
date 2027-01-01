/**
 * What becomes of the money in a closed final channel. The claim builders know
 * every output of a commitment: they mark which ones are this side's, or may
 * become it, and the chain watcher's claims pass notes what it reads of each.
 * The channel manager keeps the answer (channel/final-closes.ts). Nothing here
 * decides or sends anything.
 */
import { Transaction } from 'bitcoinjs-lib';
import type {
	IAssetSpliceLeaves,
	IFinalCommitmentView
} from '../channel/final-opening-commitment';
import { sha256 } from '../crypto/provider';
import {
	buildTaprootSecondLevelOutput,
	buildTaprootToLocalOutput,
	buildTaprootToRemoteOutput
} from '../script/commitment-taproot';
import { afterFee, type ILeastFees } from './final-claim-fees';
import type { IFinalOutputClaim } from './final-output-claims';

/** `sent` and `received`: a payment that was open; `penalty`: what the peer gave up with an old state. */
export type FinalClosePartKind = 'balance' | 'sent' | 'received' | 'penalty';

/** An output that is this side's, or may become it. */
export interface IFinalClosePart {
	outputIndex: number;
	kind: FinalClosePartKind;
	/** It carries units of an asset. */
	asset: boolean;
	/** By how many blocks this side's claim comes after its own block at least. */
	delay: number;
	/** The expiry of its payment. */
	expiry?: number;
	/** A payment to this side whose preimage it does not have. */
	undecided: boolean;
	/** It can never pay for its own claim. */
	left: boolean;
	/** Whether a spend of it with this witness is this side's. */
	mine(witness: readonly Buffer[]): boolean;
	/** The output that holds it after `spend`, where this side has to claim that one too. */
	next?(spend: Transaction, index: number): IFinalClosePart | undefined;
}

/** What a builder knows of the commitment that closed a channel. */
export interface IFinalCloseParts {
	/** Whether the commitment is this side's. */
	local: boolean;
	/** Whether it is an asset channel's. */
	asset: boolean;
	/** The data here does not have it (chain/later-commitment.ts). */
	later?: { unknownPayments?: number };
	/** Absent where this side's balance on it cannot be told: it has units. */
	parts?: IFinalClosePart[];
}

/** The leaf that a script path spend ran. */
const ran = (witness: readonly Buffer[], leaf: { script: Buffer }): boolean =>
	witness.length > 1 && witness[witness.length - 2].equals(leaf.script);

/** The parts of the commitment that `view` rebuilt. */
export function partsOfCommitment(o: {
	view: IFinalCommitmentView;
	of: 'local' | 'remote' | 'revoked';
	paymentBasepoint: Buffer;
	/** Where this side's claims pay. */
	destination: Buffer;
	/** The least that they ever pay. */
	least: ILeastFees;
	/** The leaves of an asset channel's commitment. */
	assets?: IAssetSpliceLeaves;
	/** Whether this side can show the preimage of a payment to it. */
	known: (h: IFinalCommitmentView['htlcs'][number]) => boolean;
}): IFinalCloseParts {
	const { view, of, destination, assets, least } = o;
	const { revocationPubkey, localDelayedPubkey } = view.keys;
	const revoked = of === 'revoked';
	/** Whether a claim that pays at least `fee` can bring none of `value` home. */
	const left = (
		value: number,
		fee: ILeastFees['rest'],
		...witness: Buffer[]
	): boolean => {
		const claim = new Transaction();
		claim.addInput(Buffer.alloc(32), 0);
		claim.addOutput(destination, value);
		claim.setWitness(0, [Buffer.alloc(64), ...witness]);
		const sats = fee(value, claim.virtualSize());
		return (
			sats === undefined || afterFee(value, sats, destination) === undefined
		);
	};
	/** Whether a coin of the wallet never pays for this side's second-level transaction. */
	const unfunded = (h: IFinalCommitmentView['htlcs'][number]): boolean => {
		const tx = h.secondLevelTx.clone();
		const sigs = [Buffer.alloc(65), Buffer.alloc(65)];
		const preimage = h.htlc.offeredBy === 'local' ? [] : [Buffer.alloc(32)];
		tx.setWitness(0, [
			...sigs,
			...preimage,
			h.leaf.script,
			h.leaf.controlBlock
		]);
		// A P2WPKH coin, and its change.
		tx.addInput(Buffer.alloc(32), 0);
		tx.setWitness(1, [Buffer.alloc(72), Buffer.alloc(33)]);
		tx.addOutput(Buffer.alloc(22), 0);
		const { value } = view.tx.outs[h.outputIndex];
		return least.funded(value, tx.virtualSize()) === undefined;
	};
	const parts: IFinalClosePart[] = [];
	const balance = (kind: 'balance' | 'penalty'): void => {
		const own = of === 'local' || kind === 'penalty';
		const outputIndex = own ? view.outputMap.toLocal : view.outputMap.toRemote;
		if (outputIndex === undefined) return;
		const aux = own ? assets?.toLocal : assets?.toRemote;
		const format = aux ? { finalLeaf: aux } : 'final';
		const tree = buildTaprootToLocalOutput(
			revocationPubkey,
			localDelayedPubkey,
			view.toSelfDelay,
			undefined,
			format
		);
		const leaf = !own
			? buildTaprootToRemoteOutput(o.paymentBasepoint, undefined, format).spend
			: kind === 'penalty'
			? tree.revoke
			: tree.delay;
		const { value } = view.tx.outs[outputIndex];
		parts.push({
			outputIndex,
			kind,
			asset: !!aux,
			delay: kind === 'penalty' ? 0 : own ? view.toSelfDelay : 1,
			undecided: false,
			left:
				!aux &&
				left(
					value,
					kind === 'penalty' ? least.penalty : least.rest,
					leaf.script,
					leaf.controlBlock
				),
			mine: (witness): boolean => ran(witness, leaf)
		});
	};
	balance('balance');
	if (revoked) balance('penalty');
	for (const h of view.htlcs) {
		const { htlc, tree, outputIndex } = h;
		const sent = htlc.offeredBy === 'local';
		const aux = assets?.htlcs?.find(
			(a) => a.offeredBy === htlc.offeredBy && a.id === htlc.id
		);
		const second = buildTaprootSecondLevelOutput(
			revocationPubkey,
			localDelayedPubkey,
			view.toSelfDelay,
			undefined,
			aux ? { finalLeaf: aux.secondLevel } : 'final'
		);
		const { value } = view.tx.outs[outputIndex];
		const leaf =
			of === 'local' ? second.delay : sent ? tree.timeout : tree.success;
		const part = {
			kind: revoked ? 'penalty' : sent ? 'sent' : 'received',
			asset: !!aux,
			undecided: false,
			left:
				!aux &&
				(revoked
					? left(value, least.payment)
					: left(
							value,
							of === 'local' ? least.rest : least.payment,
							...(of === 'local' || sent ? [] : [Buffer.alloc(32)]),
							leaf.script,
							leaf.controlBlock
					  ))
		} as const;
		const shown = (witness: readonly Buffer[]): boolean =>
			witness.some(
				(w): boolean => w.length === 32 && sha256(w).equals(htlc.paymentHash)
			);
		parts.push({
			...part,
			outputIndex,
			delay: revoked ? 0 : 1,
			...(!revoked && { expiry: htlc.cltvExpiry }),
			undecided: !revoked && !sent && !o.known(h),
			// Once a coin has paid for the second stage, that one's own size counts.
			left: part.left || (of === 'local' && unfunded(h)),
			mine: (witness): boolean =>
				revoked
					? witness.length === 1
					: witness.length > 1 && shown(witness) !== sent,
			...(of !== 'remote' && {
				// The holder's own claim pays into an output of the same value.
				next: (spend: Transaction, index: number) =>
					spend.outs[index]?.script.equals(second.output) &&
					spend.outs[index].value === value
						? {
								...part,
								outputIndex: index,
								delay: revoked ? 0 : view.toSelfDelay,
								mine: (witness: readonly Buffer[]): boolean =>
									revoked ? witness.length === 1 : ran(witness, second.delay)
						  }
						: undefined
			})
		});
	}
	return { local: of === 'local', asset: !!assets, parts };
}

const marks = new WeakMap<readonly IFinalOutputClaim[], IFinalCloseParts>();

/** Keeps `parts` beside the claims that a builder returns. Returns `claims`. */
export function markFinalClose(
	claims: IFinalOutputClaim[],
	parts: IFinalCloseParts
): IFinalOutputClaim[] {
	marks.set(claims, parts);
	return claims;
}

/** What `claims` were marked with, if their builder knew the commitment. */
export const finalCloseParts = (
	claims: readonly IFinalOutputClaim[]
): IFinalCloseParts | undefined => marks.get(claims);

/** The transaction that spends a part, as far as it is known. */
export interface IFinalCloseSpend {
	txid: string;
	/** 0 in the mempool. */
	height: number;
	/** Whether it is this side's. */
	mine: boolean;
	/** The wallet host has the units that it pays out, or no host is asked. */
	imported?: true;
}

/** What one claims pass reads of an output, and of the one that holds its money after it. */
export class FinalCloseRead {
	/** Whether the server showed the output unspent, or its spend. */
	answered = false;
	/** What keeps a claim back that could go now. */
	waits?: 'coin' | 'fee' | 'host' | 'server';
	/** As the last pass left it, until this one reads it. */
	spend?: IFinalCloseSpend;
	private moved?: FinalCloseRead;

	constructor(
		readonly part: IFinalClosePart,
		/** The transaction whose output it is, and the height of its block or 0. */
		readonly source: Transaction,
		readonly height: number,
		/** The spend of an output that is on record. */
		private readonly known: (
			txid: string,
			index: number
		) => IFinalCloseSpend | undefined
	) {
		this.spend = known(source.getId(), part.outputIndex);
	}

	/** Whether what the server says of it still decides something. */
	get open(): boolean {
		return !this.part.left && !this.part.undecided;
	}

	/** Whether nothing of it is left to ask. */
	get whole(): boolean {
		return this.moved?.whole ?? (!this.open || this.answered);
	}

	/** The read of the output that holds it now. */
	get last(): FinalCloseRead {
		return this.moved?.last ?? this;
	}

	unspent(): void {
		this.answered = true;
		this.spend = this.moved = undefined;
	}

	/** The spend on record is still there. */
	still(height: number): void {
		this.answered = true;
		this.spend = { ...this.spend!, height: Math.max(0, height) };
	}

	/**
	 * Input `index` of `tx` spends it. Returns the read of the output that holds
	 * it now, if this side has to claim that one too.
	 */
	spentBy(
		tx: Transaction,
		index: number,
		height: number
	): FinalCloseRead | undefined {
		const txid = tx.getId();
		const at = Math.max(0, height);
		const { imported } =
			this.spend?.txid === txid ? this.spend : { imported: undefined };
		this.answered = true;
		this.spend = {
			txid,
			height: at,
			mine: this.part.mine(tx.ins[index].witness),
			...(imported && { imported })
		};
		const next = this.part.next?.(tx, index);
		this.moved = next && new FinalCloseRead(next, tx, at, this.known);
		return this.moved;
	}

	/** The wallet host has what the spend pays out, or no host is asked. */
	taken(): void {
		if (this.spend) this.spend.imported = true;
	}

	/** The server took `tx`. If it claims the output, no block has that yet. */
	sent(tx: Transaction): void {
		const from = this.source.getHash();
		const index = tx.ins.findIndex(
			(input): boolean =>
				input.index === this.part.outputIndex && input.hash.equals(from)
		);
		if (index >= 0) this.spentBy(tx, index, 0)?.unspent();
	}
}

/** One claims pass over the transaction that closed a final channel. */
export interface IFinalClosePass {
	/** What there is to read. None once all of it is over for good. */
	readonly reads: readonly FinalCloseRead[];
	/** Present once all of it is over for good. */
	readonly over?: true;
	/** `whole`: the pass came to its end at a tip that this run has seen. */
	end(whole: boolean): void;
}
