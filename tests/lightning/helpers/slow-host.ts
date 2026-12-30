/**
 * A wallet host that works on a call for as long as the test says, on a clock
 * that the test moves. It reads `currentLock()` first and right before it
 * writes, as a wallet host does, and refuses when the lock has nothing to say.
 */
import sinon from 'sinon';

const SECOND = 1000;
export const MINUTE = 60 * SECOND;
/** The answer comes 10 seconds after the third recheck of the chain watcher. */
export const SLOW = 3 * MINUTE + 10 * SECOND;
export const LOCK_MOVED =
	'ERR_HOST_REFUSED: Original device lock disagrees with the candidate or chain';
/** Two tips told in one turn, each with whether it is known to build on the last one. */
export const TWO_TIPS: { [what: string]: [boolean, boolean] } = {
	'a tip on the last one and one that may not be on it': [true, false],
	'a tip that may not be on the last one and one on it': [false, true]
};

/** Let what runs without a clock run. */
export const tick = async (turns = 12): Promise<void> => {
	for (let i = 0; i < turns; i++)
		await new Promise<void>((resolve): void => {
			setImmediate(resolve);
		});
};

export interface ISlowCall {
	/** What the host was asked. */
	name: string;
	block?: string;
	/** Seconds since the clock began. */
	at: number;
	/** `out`, `answered`, or the host's refusal. */
	end: string;
	/** Whether its `currentLock()` answers now. */
	holds(): boolean;
}

export class SlowHost {
	readonly calls: ISlowCall[] = [];
	/** How long each kind of call takes, in milliseconds. */
	takes: { [name: string]: number } = {};
	/** What a kind of call that begins now is refused with at its end. */
	refuses: { [name: string]: string } = {};
	/** What happens, once, between a call's last look at the lock and its write, in the turn of both. */
	atWrite: { [name: string]: () => void } = {};
	/** The blocks whose import the host has: written by one, taken out by a retraction. */
	readonly kept = new Set<string>();
	private readonly clock = sinon.useFakeTimers({
		now: 1_800_000_000_000,
		toFake: [
			'Date',
			'setTimeout',
			'clearTimeout',
			'setInterval',
			'clearInterval'
		]
	});
	private readonly begun = Date.now();

	stop(): void {
		this.clock.restore();
	}

	get seconds(): number {
		return Math.round((Date.now() - this.begun) / SECOND);
	}

	/** Move the clock to `seconds` since it began, a second at a time. */
	async until(seconds: number): Promise<void> {
		while (this.seconds < seconds) {
			this.clock.tick(SECOND);
			await tick();
		}
	}

	async answer(
		name: string,
		ctx?: { blockHash: string; currentLock(): unknown }
	): Promise<void> {
		const call: ISlowCall = {
			name,
			block: ctx?.blockHash,
			at: this.seconds,
			end: 'out',
			holds: (): boolean => !!ctx?.currentLock()
		};
		this.calls.push(call);
		const refusal = this.refuses[name];
		try {
			if (ctx && !ctx.currentLock()) throw new Error(LOCK_MOVED);
			if (this.takes[name])
				await new Promise<void>((resolve): void => {
					setTimeout(resolve, this.takes[name]);
				});
			if (refusal) throw new Error(refusal);
			if (ctx && !ctx.currentLock()) throw new Error(LOCK_MOVED);
			const meanwhile = this.atWrite[name];
			delete this.atWrite[name];
			meanwhile?.();
			if (ctx && name === 'retract') this.kept.delete(ctx.blockHash);
			else if (ctx && name !== 'verify') this.kept.add(ctx.blockHash);
			call.end = 'answered';
		} catch (error) {
			call.end = (error as Error).message;
			throw error;
		}
	}

	asked(name: string): ISlowCall[] {
		return this.calls.filter((c): boolean => c.name === name);
	}

	/** When each call of a kind came. */
	times(name: string): number[] {
		return this.asked(name).map((c): number => c.at);
	}

	/**
	 * Each call of a kind: when it came, for which block, and how it ended. The
	 * calls of an opening carry no block.
	 */
	ends(name: string, blocks: { [name: string]: string } = {}): string[] {
		return this.asked(name).map((c): string => {
			const where = Object.keys(blocks).find((k) => blocks[k] === c.block);
			return `${c.at}${where ? ' ' + where : ''}: ${c.end}`;
		});
	}
}
