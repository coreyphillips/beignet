/**
 * Moves the commitment feerate of the final channels that this side opened
 * with the fee estimate, and tells of any channel that stays far below it.
 */
import {
	FAR_BELOW_BLOCKS,
	farBelow,
	FEE_UPDATE_BLOCKS,
	followingFeerate,
	usableEstimate,
	type IFinalFeerate
} from '../channel/final-feerates';
import type { IFeeEstimate } from '../chain/types';

export type FinalFeerateEvent =
	| {
			action: 'final_update_sent';
			channelId: string;
			feeratePerKw: number;
			to: number;
	  }
	| {
			action: 'final_update_withheld';
			channelId: string;
			feeratePerKw: number;
			to: number;
			highestFeeratePerKw: number;
			error?: string;
	  }
	| {
			action: 'final_feerate_far_below';
			channelId: string;
			feeratePerKw: number;
			estimatePerKw: number;
			blocks: number;
	  };

export interface IFinalFeeratePorts {
	height(): number;
	estimate(): IFeeEstimate | null;
	/** Of every open final channel, or of one. */
	feerates(only?: string): IFinalFeerate[];
	/** Left out, the rates are only looked at. */
	update?(
		channelId: string,
		feeratePerKw: number
	): { ok: boolean; error?: string };
	tell(event: FinalFeerateEvent): void;
}

/** What it remembers is kept in memory only: a restart may send one update early. */
export class FinalFeerateFollower {
	private readonly updatedAt = new Map<string, number>();
	/** Channels whose rate cannot follow, told once until that changes. */
	private readonly withheld = new Set<string>();
	private readonly below = new Map<string, { since: number; told: boolean }>();

	constructor(private readonly ports: IFinalFeeratePorts) {}

	/** Once a block for every channel, and for one as soon as it takes updates again. */
	look(only?: string): void {
		const usable = usableEstimate(this.ports.estimate(), Date.now());
		if ('fault' in usable) return;
		const channels = this.ports.feerates(only);
		for (const channel of channels) {
			this.follow(channel, usable.perKw);
			this.compare(channel, usable.perKw);
		}
		if (only) return;
		const open = new Set(channels.map((c): string => c.channelId));
		for (const known of [this.updatedAt, this.withheld, this.below])
			for (const id of known.keys()) if (!open.has(id)) known.delete(id);
	}

	private follow(
		{ channelId, feeratePerKw, highestFeeratePerKw }: IFinalFeerate,
		estimatePerKw: number
	): void {
		if (!this.ports.update || highestFeeratePerKw === undefined) return;
		const move = followingFeerate(
			feeratePerKw,
			estimatePerKw,
			highestFeeratePerKw
		);
		if (!move) {
			this.withheld.delete(channelId);
			return;
		}
		let error: string | undefined;
		if ('to' in move) {
			const height = this.ports.height();
			const last = this.updatedAt.get(channelId);
			if (last !== undefined && height - last < FEE_UPDATE_BLOCKS) return;
			const sent = this.ports.update(channelId, move.to);
			if (sent.ok) {
				this.updatedAt.set(channelId, height);
				this.withheld.delete(channelId);
				this.ports.tell({
					action: 'final_update_sent',
					channelId,
					feeratePerKw,
					to: move.to
				});
				return;
			}
			error = sent.error;
		}
		if (this.withheld.has(channelId)) return;
		this.withheld.add(channelId);
		this.ports.tell({
			action: 'final_update_withheld',
			channelId,
			feeratePerKw,
			to: 'to' in move ? move.to : move.withheld,
			highestFeeratePerKw,
			...(error !== undefined && { error })
		});
	}

	private compare(
		{ channelId, feeratePerKw }: IFinalFeerate,
		estimatePerKw: number
	): void {
		if (!farBelow(feeratePerKw, estimatePerKw)) {
			this.below.delete(channelId);
			return;
		}
		const height = this.ports.height();
		const spell = this.below.get(channelId) ?? { since: height, told: false };
		this.below.set(channelId, spell);
		if (spell.told || height - spell.since < FAR_BELOW_BLOCKS) return;
		spell.told = true;
		this.ports.tell({
			action: 'final_feerate_far_below',
			channelId,
			feeratePerKw,
			estimatePerKw,
			blocks: FAR_BELOW_BLOCKS
		});
	}
}
