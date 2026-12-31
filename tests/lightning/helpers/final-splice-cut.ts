/** What the tests of a plain final splice that is cut off share. */
import { expect } from 'chai';
import { Transaction } from 'bitcoinjs-lib';
import type { IFinalSpliceAttempt } from '../../../src/lightning/channel/final-splice-state';
import { ChannelState } from '../../../src/lightning/channel/types';
import { ERA_SPLICE_OUT, setEraProvider } from './conversion-lock';
import { settleLong } from './conversion-two-exits';
import { reportDepth, rowOf, type IRatedPair } from './final-rates';

/** How the messages of the next connection come. */
export const ORDERS = [
	'before the depth',
	'after the depth',
	"the stopped side's first",
	"the other side's first"
] as const;
export type Order = (typeof ORDERS)[number];

export const attemptOf = (
	p: IRatedPair,
	i: 0 | 1
): Pick<IFinalSpliceAttempt, 'aborted' | 'funded' | 'messages'> =>
	p.stores[i].loadFinalSpliceAttempts(p.id).at(-1)!;

/** Side `from` starts a splice, and the link runs until idle. */
export async function startSplice(p: IRatedPair, from: 0 | 1): Promise<void> {
	setEraProvider(p);
	try {
		p.managers[from].startFinalSplice(p.channelId, ERA_SPLICE_OUT);
	} catch (error) {
		// Without power its own caller hears of nothing.
		expect(String(error)).to.include('no power');
	}
	await settleLong(p);
}

/** The two connect again. `stopped` came back and does not know the depth yet. */
export async function connectAgain(
	p: IRatedPair,
	stopped: 0 | 1,
	order: Order = 'before the depth'
): Promise<void> {
	p.link.clearRules();
	setEraProvider(p);
	if (p.link.connected) p.disconnect();
	if (order === 'after the depth') reportDepth(p, stopped);
	if (order.endsWith('first')) {
		const first = order.startsWith('the stopped') ? stopped : 1 - stopped;
		p.link.hold((m) => m.from !== first);
	}
	await p.reconnect();
	await settleLong(p);
	p.link.clearRules();
	p.link.release();
	await settleLong(p);
	// The side that is funded first asks for one connection more.
	const funded = ([0, 1] as const).some((i) => attemptOf(p, i)?.funded);
	if (!p.link.connected && funded) {
		await p.reconnect();
		await settleLong(p);
	}
}

/**
 * Both sides hold one funding on a live connection, and nothing is closed.
 * Returns the splice that is signed, or none when it ended.
 */
export function expectSame(p: IRatedPair, label: string): string | undefined {
	const [a, b] = ([0, 1] as const).map((i): string | undefined => {
		const attempt = attemptOf(p, i);
		if (!attempt || attempt.aborted !== undefined) return undefined;
		return attempt.funded
			? Transaction.fromHex(attempt.funded).getId()
			: 'under way';
	});
	for (const i of [0, 1] as const)
		for (const raw of p.broadcasts[i])
			expect(
				Transaction.fromBuffer(raw).getId(),
				`${label}: side ${i} closes by force`
			).to.equal(a);
	expect(a, label + ': the same splice').to.equal(b);
	expect(a, label).to.not.equal('under way');
	for (const i of [0, 1] as const)
		expect(rowOf(p, i).state, `${label}: side ${i} is usable`).to.equal(
			ChannelState.NORMAL
		);
	if (!a)
		expect(p.recycled, label + ': one connection').to.deep.equal([[], []]);
	return a;
}
