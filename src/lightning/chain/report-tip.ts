/**
 * The report mark (#2151 Step 6c2, v1.2 item 1). A chain watcher marks its
 * manager, for the length of one synchronous `handleFundingSpent` call,
 * with whether the final funding spend scan behind it began its reads at
 * the watcher's current tip. A scan answered from a chain a later header
 * replaced must not end a released conversion at a depth counted on the
 * new tip; the next block's scan, which starts there, reports again.
 *
 * A call with no mark (a direct caller, an embedder driving the chain
 * itself) counts at the manager's tip. Internal: not in the chain barrel,
 * so the API snapshot does not change.
 */

/** Keyed by the manager, so a dropped manager takes its mark with it. */
const marks = new WeakMap<object, boolean>();

/** Mark `manager`'s report in progress as current or stale. */
export function markReportCurrent(manager: object, current: boolean): void {
	marks.set(manager, current);
}

/** Clear `manager`'s mark once its report returned or threw. */
export function clearReportMark(manager: object): void {
	marks.delete(manager);
}

/** The mark of `manager`'s report in progress; undefined when none is marked. */
export function reportCurrent(manager: object): boolean | undefined {
	return marks.get(manager);
}
