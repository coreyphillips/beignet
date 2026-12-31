/**
 * Under mainnet's rules, what the way out of a final channel waits for until a
 * block has it, and since when no read of the channel's funding has an answer.
 * Both are for the channel's row and the log. They are kept in memory, so that
 * a start tells them, and counts their time, anew. What an exit waits for that
 * nothing has asked for yet is in final-deadline-waits.ts, under any rules.
 */

/**
 * `block`: the server has the close, and the next blocks decide. `coin`: a
 * child that pays more needs a confirmed coin that the wallet does not have.
 * `package`: the server refuses the exit alone and takes no two transactions
 * at once. `fee`: the exit is at the most that it may cost, or that is not
 * enough for one that pays more. `server`: the server refuses it for another
 * reason, or has not shown it yet. `peer`: the time limit of a payment wants an
 * exit, now or within 6 blocks, which goes out once the peer has spoken, or at
 * `untilHeight`.
 */
export type FinalExitWait =
	| 'block'
	| 'coin'
	| 'package'
	| 'fee'
	| 'server'
	| 'peer';

export interface IFinalExitWait {
	waitsFor: FinalExitWait;
	/** Since when, in ms since the epoch. */
	since: number;
	/** With `peer`: the block at which the exit goes out without its word. */
	untilHeight?: number;
}

export class FinalExitWaits {
	private readonly exits = new Map<string, IFinalExitWait>();
	/** By channel and funding txid. */
	private readonly unread = new Map<string, Map<string, number>>();

	constructor(
		private readonly on: {
			/** Whether the wallet runs under mainnet's rules. */
			rules: () => boolean;
			/** Whether an exit of this channel was asked for, or just this one. */
			asked: (id: string, txid?: string) => boolean;
			/** A new word, or null once there is nothing to wait for. */
			exit: (id: string, waitsFor: FinalExitWait | null, why?: string) => void;
			funding: (id: string, txid: string, unread: boolean) => void;
		}
	) {}

	/**
	 * Whether `txid`, which goes to the server now, is the exit that was asked
	 * for. `lost`: the server took it before, and does not show it.
	 */
	sent(id: string, txid: string, lost: boolean): boolean {
		if (!this.on.rules() || !this.on.asked(id, txid)) return false;
		if (lost) this.note(id, 'server', 'the server took it and has it no more');
		else if (!this.exits.has(id)) this.note(id, 'server');
		return true;
	}

	/**
	 * The word for the channel's end, or none once a block has it. `idle`: what
	 * ends it brings this side nothing to claim, as a close that both signed,
	 * so there is a word only where an exit was asked for.
	 */
	note(
		id: string,
		waitsFor: FinalExitWait | null,
		why?: string,
		idle = false
	): void {
		const last = this.exits.get(id);
		if (
			!this.on.rules() ||
			last?.waitsFor === (waitsFor ?? undefined) ||
			(idle && !last)
		)
			return;
		if (waitsFor) this.exits.set(id, { waitsFor, since: Date.now() });
		else this.exits.delete(id);
		this.on.exit(id, waitsFor, why);
	}

	/** One check of a funding: whether a read of it had an answer, and showed it unspent. */
	read(id: string, txid: string, answered: boolean, unspent: boolean): void {
		if (!this.on.rules()) return;
		// Another side's commitment that waited here is gone again.
		if (unspent && this.exits.has(id) && !this.on.asked(id))
			this.note(id, null);
		const since = this.unread.get(id) ?? new Map<string, number>();
		if (since.has(txid) === !answered) return;
		if (answered) since.delete(txid);
		else since.set(txid, Date.now());
		this.unread.set(id, since);
		this.on.funding(id, txid, !answered);
	}

	/** For the channel's row, while no block has its close. */
	row(
		id: string,
		fundings: () => readonly string[]
	): { exit?: IFinalExitWait; fundingUnreadSince?: number } {
		const exit = this.exits.get(id);
		const unread = this.unread.get(id);
		const times = unread?.size
			? fundings().flatMap((txid) => unread.get(txid) ?? [])
			: [];
		return {
			...(exit && { exit: { ...exit } }),
			...(times.length && { fundingUnreadSince: Math.min(...times) })
		};
	}
}
