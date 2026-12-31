/**
 * What the chain server says of the inputs of a final splice before this side
 * signs it for release, and what the channel's row says while the splice waits.
 */
import type { Transaction } from 'bitcoinjs-lib';

/**
 * `server`: it has no answer for an input, or calls the channel's own funding
 * spent, which is a close that it has yet to show. `wallet`: the answers are
 * there, and this side's wallet cannot sign yet. `peer`: this side has signed
 * for release and waits for the peer's signature.
 */
export type SpliceWait = 'server' | 'wallet' | 'peer';

export interface ISpliceWait {
	waitsFor: SpliceWait;
	/** Since when, in ms since the epoch. */
	since: number;
}

export type SpliceInputVerifier = (coin: {
	txid: Buffer;
	vout: number;
	scriptPubKey: Buffer;
}) => Promise<'unspent' | 'spent-or-missing' | 'spent' | 'unknown'>;

/** Nothing is signed on it, and nothing that the peer has signed ends for it. */
export class SpliceInputsUnread extends Error {}

/** The wallet asks its connection again every ten seconds. */
const PAUSES_MS = [0, 250, 1250, 4000, 6500];
const LOOK_MS = 12_000;

/**
 * The inputs that another transaction has spent, by index, once each has an
 * answer. A server that has none gets 12 seconds to come back. Each pass asks for
 * every input again, so that no answer outlives a later spend. `bound` says that
 * the peer has signed for release; before that a spent input ends the look.
 * `current` throws once the answer is of no use any more.
 */
export async function spentSpliceInputs(
	splice: { tx: Transaction; scripts: readonly Buffer[]; sharedIndex: number },
	ask: SpliceInputVerifier,
	current: () => void,
	bound = true
): Promise<number[]> {
	const begun = Date.now();
	for (const pause of PAUSES_MS) {
		// A server can also take long to give no answer.
		if (pause && Date.now() - begun >= LOOK_MS) break;
		if (pause)
			await new Promise<void>((resolve) => {
				setTimeout(resolve, pause).unref?.();
			});
		current();
		const spent: number[] = [];
		let answered = true;
		for (const [index, coin] of splice.tx.ins.entries()) {
			const verdict = await ask({
				txid: Buffer.from(coin.hash),
				vout: coin.index,
				scriptPubKey: Buffer.from(splice.scripts[index])
			});
			current();
			answered = verdict !== 'unknown';
			if (!answered) break;
			if (verdict === 'unspent') continue;
			if (!bound || index === splice.sharedIndex)
				throw new SpliceInputsUnread('Splice input is spent or missing');
			spent.push(index);
		}
		if (answered) return spent;
	}
	throw new SpliceInputsUnread('Splice input is not verified unspent');
}

/** Kept in memory, so that a start counts the time anew. */
export class SpliceWaits {
	private readonly waits = new Map<
		string,
		{ wait: ISpliceWait; told: Set<string> }
	>();

	/** The time of a word counts from when it was first true. */
	note(id: string, waitsFor: SpliceWait): void {
		const last = this.waits.get(id);
		if (last?.wait.waitsFor === waitsFor) return;
		this.waits.set(id, {
			wait: { waitsFor, since: Date.now() },
			told: last?.told ?? new Set()
		});
	}

	/** Whether `reason` was not told yet since the splice waits. */
	tells(id: string, reason: string): boolean {
		const told = this.waits.get(id)?.told;
		if (!told || told.has(reason)) return false;
		told.add(reason);
		return true;
	}

	end(id: string): void {
		this.waits.delete(id);
	}

	get(id: string): ISpliceWait | undefined {
		const last = this.waits.get(id);
		return last && { ...last.wait };
	}
}
