/**
 * Finds the transaction that spent a funding output by its txid, while the
 * server has no answer for the funding. What can spend it is known: the ends
 * of the channel that this side holds, and every commitment of the peer that
 * it signed. The server is asked for a few of them at a time until each was
 * asked for once, and then for all of them again.
 *
 * A busy server refuses a read now and then, so the search begins at the first
 * block or minute at which the funding has no answer again.
 *
 * It makes no request itself and decides nothing. What the server has goes to
 * the chain watcher, which checks it and handles it as any other spend. That
 * the server does not have one says nothing about the channel.
 */

/** The most txids that one turn asks for, for all fundings together. */
export const SEARCH_TURN = 200;
/**
 * How many go in one message, as many as every server is known to take at
 * once. The next one waits for the answers to this one.
 */
export const SEARCH_MESSAGE = 20;
/** The least time from the start of a turn to the next, in ms: blocks can come in bursts. */
export const SEARCH_PAUSE_MS = 30_000;
/** One question of so many is for the likeliest, while there are others. */
const LIKELY_ONE_IN = 4;
const TXID_BYTES = 32;

/**
 * What the server says of a transaction: its bytes, null where it has none by
 * that txid, undefined where that is no answer.
 */
export type SearchAnswer = Buffer | null | undefined;

/** What can have spent a funding, by txid in display byte order. */
export interface ICloseCandidates {
	/** The likeliest, to be asked for at each block, in this order. Read once a block. */
	first(): readonly string[];
	/** All of them, 32 bytes each. The last goes first. Read once a round. */
	rest(): Buffer;
	/** Within how many blocks each is to be asked for once. */
	within: number;
}

export interface ICloseSearchHost<K> {
	/**
	 * One message to the server. It can have answers for fewer than it was
	 * given, from the first on: the others are asked for at the next turn. One
	 * that fails has none.
	 */
	ask(txids: readonly string[]): Promise<readonly SearchAnswer[]>;
	/** Undefined for a funding that is not watched any more. */
	candidates(funding: K): ICloseCandidates | undefined;
	/**
	 * Once a block, before the others: the txid of a spend that the server
	 * shows elsewhere, as in the history of a script that every commitment of
	 * the peer pays.
	 */
	look(funding: K): Promise<string | undefined>;
	/** The server has `raw` by this txid. Whether that is a spend of the funding. */
	found(funding: K, txid: string, raw: Buffer): boolean;
	failed(error: unknown): void;
}

interface IQuestion {
	txid: string;
	/** It had no answer before. */
	again?: true;
}

/** A round through all of them: from `at` down to 0, and on from `top`. */
interface IRound {
	txids: Buffer;
	top: number;
	at: number;
	left: number;
}

interface ISearch {
	candidates: ICloseCandidates;
	/** A block or a minute came since its last turn. */
	open: boolean;
	/** The funding had no answer since then: it takes part in the next turn. */
	due: boolean;
	/** Whether it is still to be looked for elsewhere since the last block. */
	looks: boolean;
	/** The likeliest since the last block, and those of them still to ask for. */
	likely?: { all: Set<string>; left: string[] };
	round?: IRound;
	/** Another round begins once this one is through. */
	renew: boolean;
	/** To ask for before anything else. */
	queue: IQuestion[];
	/** Without an answer at this turn: once more at the next one. */
	later: IQuestion[];
	questions: number;
	/** How many of the round it went through since the last block. */
	sinceBlock: number;
	/** Whether it asked for each once since the reads began to fail. */
	through: boolean;
	scattered: boolean;
	/** The spend that the server had when it was asked for last. It goes alone. */
	found?: string;
	/** `found` was asked for in this turn, and nothing else is before the answer. */
	waits: boolean;
	/** The server has `found`: nothing is asked for until the next block. */
	rests: boolean;
}

export class CloseSearch<K> {
	/** By funding, the one that was asked for the longest time ago first. */
	private readonly searches = new Map<K, ISearch>();
	private running = false;
	/** When the last turn began, and how many txids are left of it. */
	private began = -Infinity;
	private left = 0;
	private generation = 0;

	constructor(
		private readonly host: ICloseSearchHost<K>,
		private readonly now: () => number = Date.now,
		private readonly random: () => number = Math.random
	) {}

	/** A read of the funding had no answer: the search for it begins, or goes on. */
	unread(funding: K): void {
		const candidates = this.host.candidates(funding);
		if (!candidates) return this.answered(funding);
		const search: ISearch = this.searches.get(funding) ?? {
			candidates,
			open: false,
			due: false,
			looks: true,
			renew: false,
			queue: [],
			later: [],
			questions: 0,
			sinceBlock: 0,
			through: false,
			scattered: false,
			waits: false,
			rests: false
		};
		this.searches.set(funding, search);
		search.candidates = candidates;
		search.due = search.open;
		if (this.running) return;
		// The clock can be set back, too.
		if (Math.abs(this.now() - this.began) >= SEARCH_PAUSE_MS) {
			this.began = this.now();
			this.left = SEARCH_TURN;
		}
		if (search.due && this.left > 0)
			this.turn().catch((error) => this.host.failed(error));
	}

	/** A read of the funding had an answer, which decides from here on. */
	answered(funding: K): void {
		this.searches.delete(funding);
	}

	/** The spend of the funding that the server had when it was asked for last. */
	foundFor(funding: K): string | undefined {
		return this.searches.get(funding)?.found;
	}

	/** That one is to be asked for at the next minute, too: its block is not known. */
	again(funding: K): void {
		const search = this.searches.get(funding);
		if (search) search.rests = false;
	}

	/** A block: each search has a turn once its funding has no answer again. */
	block(): void {
		for (const [funding, search] of this.searches) {
			if (!this.host.candidates(funding)) this.searches.delete(funding);
			search.open = search.looks = search.renew = true;
			search.due = search.rests = false;
			search.sinceBlock = 0;
			// With few questions to spare, the last of them have their turn first.
			if (!search.likely?.left.length) search.likely = undefined;
		}
	}

	/**
	 * A minute: a turn before the next block for a search that has not asked
	 * for each once, or would not do it again within its blocks.
	 */
	minute(): void {
		for (const search of this.searches.values()) {
			const { found, looks, rests, through } = search;
			const { likely, queue, later, round } = search;
			const total = (round?.txids.length ?? 0) / TXID_BYTES;
			const behind = search.sinceBlock * search.candidates.within < total;
			search.renew ||= behind;
			if (
				!rests &&
				(found !== undefined ||
					looks ||
					!through ||
					behind ||
					likely?.left.length ||
					queue.length ||
					later.length)
			)
				search.open = true;
		}
	}

	stop(): void {
		this.generation++;
		this.searches.clear();
		this.running = false;
		this.began = -Infinity;
	}

	private async turn(): Promise<void> {
		const { generation } = this;
		const serving = new Set<ISearch>();
		const heard = new Set<ISearch>();
		this.running = true;
		try {
			while (this.left > 0) {
				this.admit(serving);
				await this.look(serving);
				if (generation !== this.generation) return;
				const message = this.compose(serving);
				if (!message.length) break;
				let answers: readonly SearchAnswer[] = [];
				try {
					answers = await this.host.ask(message.map(({ txid }) => txid));
				} catch {
					// Asked for again at the next turn.
				}
				if (generation !== this.generation) return;
				this.left =
					answers.length < message.length ? 0 : this.left - message.length;
				message.slice(0, answers.length).forEach((question, i) => {
					heard.add(question.search);
					this.hear(question, answers[i]);
				});
				for (const { search, txid, again } of message
					.slice(answers.length)
					.reverse())
					if (txid !== search.found) search.queue.unshift({ txid, again });
			}
			for (const search of heard) this.scatter(search);
		} finally {
			if (generation === this.generation) this.running = false;
		}
	}

	/** Those whose funding had no answer again take part from here on. */
	private admit(serving: Set<ISearch>): void {
		for (const search of this.searches.values())
			if (search.due) {
				search.open = search.due = search.waits = false;
				search.queue.push(...search.later.splice(0));
				if (search.renew && !search.round?.left) search.round = undefined;
				search.renew = false;
				serving.add(search);
			}
	}

	/** Looks elsewhere for one funding, so that a slow server has a question between two. */
	private async look(serving: ReadonlySet<ISearch>): Promise<void> {
		for (const [funding, search] of this.searches) {
			if (!serving.has(search) || !search.looks || search.found !== undefined)
				continue;
			search.looks = false;
			try {
				search.found = await this.host.look(funding);
				search.rests = search.found !== undefined;
			} catch (error) {
				this.host.failed(error);
			}
			return;
		}
	}

	/** The next message: one question for each funding in turn. */
	private compose(
		serving: ReadonlySet<ISearch>
	): (IQuestion & { funding: K; search: ISearch })[] {
		const message: (IQuestion & { funding: K; search: ISearch })[] = [];
		for (let more = true; more; ) {
			more = false;
			for (const [funding, search] of [...this.searches]) {
				if (message.length >= Math.min(SEARCH_MESSAGE, this.left))
					return message;
				const question = serving.has(search) && this.next(search);
				if (!question) continue;
				message.push({ ...question, funding, search });
				more = true;
				this.searches.delete(funding);
				this.searches.set(funding, search);
			}
		}
		return message;
	}

	/** A channel that cannot be read holds up no other. */
	private contained<T>(read: () => T, none: T): T {
		try {
			return read();
		} catch (error) {
			this.host.failed(error);
			return none;
		}
	}

	private next(search: ISearch): IQuestion | undefined {
		if (search.rests || search.waits) return undefined;
		if (search.found !== undefined) {
			search.waits = true;
			return { txid: search.found };
		}
		const queued = search.queue.shift();
		if (queued) return queued;
		if (!search.likely) {
			const all = new Set(this.contained(() => search.candidates.first(), []));
			search.likely = { all, left: [...all] };
		}
		const { all, left } = search.likely;
		const likely =
			search.questions++ % LIKELY_ONE_IN === 0 ? left.shift() : undefined;
		const txid = likely ?? this.nextOfRound(search, all) ?? left.shift();
		return txid === undefined ? undefined : { txid };
	}

	/** The next one of the round that is not among the likeliest. */
	private nextOfRound(
		search: ISearch,
		likely: ReadonlySet<string>
	): string | undefined {
		if (!search.round) {
			const none = Buffer.alloc(0);
			const txids = this.contained(() => search.candidates.rest(), none);
			const left = Math.floor(txids.length / TXID_BYTES);
			search.round = { txids, top: left - 1, at: left - 1, left };
		}
		const { round } = search;
		let next: string | undefined;
		while (round.left > 0 && next === undefined) {
			const at = round.at * TXID_BYTES;
			const txid = round.txids.toString('hex', at, at + TXID_BYTES);
			round.at = round.at > 0 ? round.at - 1 : round.top;
			round.left--;
			search.sinceBlock++;
			if (!likely.has(txid)) next = txid;
		}
		search.through ||= !round.left;
		return next;
	}

	private hear(
		{
			funding,
			search,
			txid,
			again
		}: IQuestion & { funding: K; search: ISearch },
		answer: SearchAnswer
	): void {
		// The funding had an answer meanwhile.
		if (this.searches.get(funding) !== search) return;
		const before = txid === search.found;
		if (answer && this.host.found(funding, txid, answer)) {
			search.found = txid;
			search.rests = true;
		} else if (before && answer === null) {
			search.found = undefined;
			search.waits = false;
		} else if (!before && answer !== null && !again) {
			// Twice without an answer: the next round comes back to it.
			search.later.push({ txid, again: true });
		}
	}

	/**
	 * After the newest, the first round goes on from any place: so a wallet
	 * that runs for some minutes a day comes to all of them, too.
	 */
	private scatter(search: ISearch): void {
		const { round } = search;
		if (search.scattered || !round?.left) return;
		search.scattered = true;
		round.top = round.at;
		round.at = Math.floor(this.random() * (round.top + 1));
	}
}
