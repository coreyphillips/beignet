/**
 * The shared helpers of the exit withdrawals file,
 * `tests/lightning/asset-conversion-exit-withdrawals-1.test.ts` to `-3.test.ts`
 * (#2151 Step 4b, contract section 13), moved here unchanged when the file
 * was split into parts, and the setup its describe runs first.
 */
import sinon from 'sinon';
import { scratch } from './channel-type-pairs';
import {
	agreeOnTerms,
	conversionPair,
	sharedPair,
	stubConversionDescription,
	stubExitEvidence,
	stubProposal,
	type IConversionPair
} from './conversion-managers';
import {
	defaultSigning,
	REUSED_TEXTS,
	SIGNING_TEXTS
} from './conversion-signing';
import type { Scratch } from './channel-type-pairs';

export const R = REUSED_TEXTS;
export const T = SIGNING_TEXTS;
export const REF = Buffer.alloc(8, 0x4e);
export const DEADLINE_MS = 5_000;
export const SCRIPT = Buffer.from('0014' + '22'.repeat(20), 'hex');

export const fakeClock = (): sinon.SinonFakeTimers =>
	sinon.useFakeTimers({
		now: Date.now(),
		toFake: ['Date', 'setTimeout', 'clearTimeout']
	});

export function clean(p: IConversionPair): void {
	p.link.clearRules();
	p.link.held.splice(0);
	p.link.taps.splice(0);
	p.hostLog.splice(0);
	for (const i of [0, 1] as const) {
		p.errors[i].splice(0);
		p.recycled[i].splice(0);
		const h = p.hosts[i];
		h.verify = (): unknown => true;
		h.abandon = (): unknown => undefined;
		h.propose = (): unknown => stubProposal(i);
		h.describe = (ctx, _proposals, bitcoin): unknown =>
			stubConversionDescription(ctx, h.termsFor(ctx), bitcoin);
		h.verifyExits = (ctx, views): unknown => stubExitEvidence(h, ctx, views);
		p.feerateEstimates[i] = async (): Promise<number> => 1000;
	}
	defaultSigning(p);
	agreeOnTerms(p);
}

export async function reset(p: IConversionPair): Promise<void> {
	p.link.clearRules();
	p.link.held.splice(0);
	p.link.taps.splice(0);
	p.disconnect();
	await p.reconnect();
}

export const sentNames = (
	p: IConversionPair,
	from: 0 | 1,
	mark = 0
): string[] =>
	p.link.sent
		.slice(mark)
		.filter((m) => m.from === from)
		.map((m) => m.name);
export const parentsOf = (p: IConversionPair): unknown[] =>
	p.stores.map((st) => st.loadFinalChannelType(p.id));

export interface IExitWithdrawalPairs {
	s: Scratch;
	pairs: Record<string, () => Promise<IConversionPair>>;
	shared: (key: string) => Promise<IConversionPair>;
	fresh: (
		kind?: 'plain' | 'asset',
		options?: Parameters<typeof conversionPair>[2]
	) => Promise<IConversionPair>;
}

/**
 * The setup each part's describe runs first: its scratch, the three shared
 * pairs, and the hooks that restore sinon and reset the pairs a test used.
 */
export function exitWithdrawalPairs(): IExitWithdrawalPairs {
	const s = scratch('conversion-exit-withdrawals-');
	const used = new Set<string>();
	const pairs: Record<string, () => Promise<IConversionPair>> = {
		plain: sharedPair(s, 'plain'),
		asset1: sharedPair(s, 'asset', { rounds: 1 }),
		deadline: sharedPair(s, 'plain', {
			config: [{ quiescenceTimeoutMs: DEADLINE_MS }, undefined]
		})
	};
	const shared = (key: string): Promise<IConversionPair> => {
		used.add(key);
		return pairs[key]().then((p) => {
			clean(p);
			return p;
		});
	};
	const fresh = async (
		kind: 'plain' | 'asset' = 'plain',
		options?: Parameters<typeof conversionPair>[2]
	): Promise<IConversionPair> => {
		const p = await conversionPair(s, kind, options);
		clean(p);
		return p;
	};
	afterEach(async () => {
		sinon.restore();
		for (const key of [...used]) await reset(await pairs[key]());
		used.clear();
	});
	after(() => s.release());
	return { s, pairs, shared, fresh };
}
