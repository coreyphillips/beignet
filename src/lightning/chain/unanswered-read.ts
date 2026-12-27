/**
 * The unanswered read mark (#2383). An inclusion lookup throws a
 * `ChainBackendUnavailableError` when the server answers one of its reads,
 * a block header or the merkle branch, with an error, and marks it here.
 * The chain is then unavailable for that observation: the conversion lock
 * and the watcher's asset splice check ask again at the next one and do not
 * report it. The mark, not the class, decides, since a historical lookup's
 * progress is also a `ChainBackendUnavailableError` and is reported as
 * before.
 *
 * Internal: not in the chain barrel, so the API snapshot does not change.
 * It imports nothing, so the watcher reads it without an import cycle.
 */

const marked = new WeakSet<object>();

/** Mark `error` as a read the server answered with an error, and return it. */
export function unansweredRead<E extends Error>(error: E): E {
	marked.add(error);
	return error;
}

/** Whether `error` is a read `unansweredRead` marked. */
export function isUnansweredRead(error: unknown): boolean {
	return typeof error === 'object' && error !== null && marked.has(error);
}
