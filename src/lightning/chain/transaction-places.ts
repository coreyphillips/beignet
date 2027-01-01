/**
 * Finds the block that has a transaction, on a server that says of a height
 * only whether the block there has it, as the electrs do that give no
 * transaction in the verbose form. The heights are asked for from the tip down,
 * so many at each call, and the next call goes on below them.
 */

/** How many heights are asked for at once. The next ones wait for the answers. */
export const PLACES_AT_ONCE = 20;
/** The most that one call asks for: about a week of blocks. */
export const PLACES_A_TURN = 1000;
/** As far as it goes back where nobody says where to stop: a year of blocks. */
export const PLACES_BACK = 52_560;

/**
 * Whether the block at a height has a transaction. `none`: no block has it. An
 * error is no answer.
 */
export type PlaceAnswer = 'here' | 'elsewhere' | 'none';

export interface IPlaceHints {
	/** The height of the block that had it before. */
	known?: number;
	/** No block below this height can have it. */
	since?: number;
}

/** What is known of one transaction. */
interface ILooked {
	/** The block that had it when it was asked for last. */
	at?: number;
	/** The first and the last of the blocks that do not have it. */
	without?: [number, number];
}

const down = (from: number, to: number): number[] =>
	Array.from({ length: Math.max(0, from - to + 1) }, (_, i) => from - i);

export class TransactionPlaces {
	private readonly looked = new Map<string, ILooked>();
	private readonly running = new Map<
		string,
		Promise<number | null | undefined>
	>();

	constructor(
		private readonly ask: (
			txid: string,
			heights: readonly number[]
		) => Promise<readonly PlaceAnswer[]>
	) {}

	/**
	 * The height of the block that has it, null where none has, undefined while
	 * it is not found.
	 */
	find(
		txid: string,
		tip: number,
		hints: IPlaceHints = {}
	): Promise<number | null | undefined> {
		let running = this.running.get(txid);
		if (!running) {
			running = this.look(txid, tip, hints).finally(() =>
				this.running.delete(txid)
			);
			this.running.set(txid, running);
		}
		return running;
	}

	private async look(
		txid: string,
		tip: number,
		{ known, since = 0 }: IPlaceHints
	): Promise<number | null | undefined> {
		const at = async (
			heights: readonly number[]
		): Promise<number | null | undefined> => {
			const answers = await this.ask(txid, heights);
			const here = heights[answers.indexOf('here')];
			if (here !== undefined) this.looked.set(txid, { at: here });
			else if (answers.includes('none')) this.looked.delete(txid);
			else return undefined;
			return here ?? null;
		};
		const before = this.looked.get(txid) ?? {};
		// One question tells whether any block has it.
		const place = await at([before.at || known || tip]);
		if (place !== undefined) return place;

		// The server can be a block ahead.
		const top = tip + 1;
		const floor = Math.max(1, since, top - PLACES_BACK);
		const edge = Math.max(floor, top - PLACES_AT_ONCE + 1);
		// It goes on below those of the last call, if they join the newest.
		const [first, last] = before.without ?? [edge, edge];
		let low = last >= edge - 1 ? Math.min(first, edge) : edge;
		// The newest go each time: a new branch can have it in one of them.
		let next = down(top, edge);
		for (let asked = 0; next.length && asked < PLACES_A_TURN; ) {
			const found = await at(next);
			if (found !== undefined) return found;
			asked += next.length;
			low = Math.min(low, next[next.length - 1]);
			this.looked.set(txid, { without: [low, top] });
			next = down(low - 1, Math.max(floor, low - PLACES_AT_ONCE));
		}
		return undefined;
	}
}
