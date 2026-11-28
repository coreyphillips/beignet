/**
 * The shared helpers of the failures file,
 * `tests/lightning/asset-conversion-failures-1.test.ts` and `-2.test.ts` (#2151
 * Step 3a, test 6, and its amendments), moved here unchanged when the file was
 * split into parts.
 */
import sinon from 'sinon';
import {
	agreeOnTerms,
	startConversion,
	track,
	type IConversionPair,
	type WireMatch
} from './conversion-managers';

export const DECLINED = 'Asset conversion host declined the terms';
export const WITHDRAWN = 'Asset conversion withdrawn';
export const DISCONNECTED = 'Peer disconnected';
export const SPLICE_INIT_MISMATCH =
	'Asset conversion splice_init does not match its terms';
export const SPLICE_ACK_MISMATCH =
	'Asset conversion splice_ack does not match its terms';
export const EXPIRED = 'Asset conversion agreement has expired';
export const CLOSE = 'Asset conversion ended by a close';
export const QUIET = 'Asset conversion requires a quiescent channel';
export const fakeClock = (): sinon.SinonFakeTimers =>
	sinon.useFakeTimers({
		now: Date.now(),
		toFake: ['Date', 'setTimeout', 'clearTimeout']
	});
export const REF = Buffer.alloc(8, 0x21);
/** A's splice_ack and the layout it sends with it (step 3b): I stays in init-sent. */
export const spliceAckAndLayout: WireMatch = (m) =>
	m.from === 1 && (m.name === 'SPLICE_ACK' || m.name === 'asset_splice:0');

export async function run(
	p: IConversionPair,
	side: 0 | 1 = 0
): Promise<ReturnType<typeof track>> {
	const start = track(
		startConversion(p.managers[side], p.channelId, { reference: REF })
	);
	await p.settle();
	return start;
}

export function clean(p: IConversionPair): void {
	p.link.clearRules();
	p.link.held.splice(0);
	p.hostLog.splice(0);
	agreeOnTerms(p);
	for (const h of p.hosts) {
		h.verify = (): unknown => true;
		h.abandon = (): unknown => undefined;
	}
}
