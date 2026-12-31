/**
 * Under mainnet's rules, how long the coins of a final channel's children and
 * claims are set aside while the server shows no close of the channel: what
 * they were for has left the server, and the channel goes on. No block can have
 * it for now, so the coins are let go 6 blocks after the first that shows none.
 * A commitment that somebody still wants is back within a block or two. One
 * that comes back later has its coins set aside again.
 *
 * The height of that first block is one line in the store, so that the short
 * runs of an application get there too. It is there only while a channel has
 * such coins. A start sets them aside until the server has answered.
 */
import type { SqliteStorage } from '../storage/sqlite-storage';

const KEY = 'final-quiet/';
/** As deep as the close that ends them (`ASSET_FAIL_BACK_DEPTH`). */
const BLOCKS = 6;

interface IQuiet {
	/** The first tip without a close. */
	since?: number;
	/** The last one that was read in this run. */
	last?: number;
}

export class FinalQuiet {
	private readonly channels = new Map<string, IQuiet>();

	constructor(
		private readonly on: {
			store: () => Pick<
				SqliteStorage,
				'loadMetadata' | 'saveMetadata' | 'deleteMetadata'
			>;
			/** Whether an exit of the channel was asked for: it goes to the server until a block has it. */
			asked: (id: string) => boolean;
			/** Whether a child or a claim of the channel holds a coin. */
			holds: (id: string) => boolean;
			/** The channel's coins are let go, or set aside again. */
			changed: (id: string) => void;
		}
	) {}

	/**
	 * Every funding of the channel was read at `tip`, and none has a close.
	 * False where one is still to come.
	 */
	none(id: string, tip: number): boolean {
		if (this.on.asked(id)) {
			this.shown(id);
			return false;
		}
		const quiet = this.of(id);
		const was = this.over(id);
		if (quiet.since === undefined ? this.on.holds(id) : tip < quiet.since) {
			this.on.store().saveMetadata(KEY + id, String(tip));
			quiet.since = tip;
		}
		quiet.last = tip;
		if (this.over(id) !== was) this.on.changed(id);
		return true;
	}

	/** The server has a close of the channel, or is about to get one. */
	shown(id: string): void {
		const was = this.over(id);
		if (this.of(id).since !== undefined)
			this.on.store().deleteMetadata(KEY + id);
		this.channels.set(id, {});
		if (was) this.on.changed(id);
	}

	/** Whether the channel's children and claims hold nothing. */
	over(id: string): boolean {
		const { since, last } = this.channels.get(id) ?? {};
		return since !== undefined && last !== undefined && last - since >= BLOCKS;
	}

	private of(id: string): IQuiet {
		let quiet = this.channels.get(id);
		if (!quiet) {
			const since = this.on.store().loadMetadata(KEY + id);
			this.channels.set(id, (quiet = since ? { since: Number(since) } : {}));
		}
		return quiet;
	}
}
