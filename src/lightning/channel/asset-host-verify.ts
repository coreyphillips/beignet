/** A host that has not answered for this long is asked again. */
const LOST_MS = 60 * 60_000;

interface ICall {
	blockHash: string;
	/** The tip of the check that asked. */
	tip: number;
	at: number;
	/** The host answered, whoever hears it. */
	done?: true;
	answer: Promise<void>;
}

/**
 * The wallet host's check of a funding in its block. A host can need longer
 * than the time between two checks of ours, so it is not asked again while it
 * works, and its answer counts for the newest check that finds the funding in
 * that block, whichever asked. It is heard once: a yes that comes while no
 * check is current is the next one's, and after a refusal that nobody waited
 * for the next one asks again.
 */
export class AssetHostVerify {
	private call?: ICall;

	/** The funding's output is not as it was when the host was asked: the next check asks again. */
	end(): void {
		this.call = undefined;
	}

	/**
	 * The host's answer for a check at `tip` that found the funding in
	 * `blockHash`: true when it verified it, false when the check is no longer
	 * the `newest`. A throw is the host's refusal. `ask` is given what says
	 * whether its call still counts. Checks that run in turn, so that none can
	 * wait here, say with `waits` that a newer one does.
	 */
	async hear(
		blockHash: string,
		tip: number,
		newest: () => boolean,
		ask: (stands: () => boolean) => Promise<void>,
		waits = (): boolean => false
	): Promise<boolean> {
		const out = this.call;
		const joined =
			out?.blockHash === blockHash &&
			(out.done || Date.now() - out.at < LOST_MS);
		const call = joined ? out! : this.begin(blockHash, tip, ask);
		try {
			await call.answer;
		} catch (error) {
			const heard = newest();
			if (this.call === call && (heard || !waits())) this.call = undefined;
			if (!heard) return false;
			// Another tip can answer what this one refused.
			if (joined && call.tip !== tip)
				return this.hear(blockHash, tip, newest, ask, waits);
			throw error;
		}
		if (!newest()) return false;
		this.call = undefined;
		return true;
	}

	private begin(
		blockHash: string,
		tip: number,
		ask: (stands: () => boolean) => Promise<void>
	): ICall {
		const call: ICall = {
			blockHash,
			tip,
			at: Date.now(),
			// Not in this turn: the host looks first at whether its call stands.
			answer: Promise.resolve()
				.then((): Promise<void> => ask((): boolean => this.call === call))
				.finally((): void => {
					call.done = true;
				})
		};
		this.call = call;
		return call;
	}
}
