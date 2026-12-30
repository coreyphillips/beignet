/**
 * The connection breaks at each message of an asset update round, in each
 * direction on its own, with something for the next round waiting at neither
 * side, at one or at both; or one side stops there. After the reconnect the
 * round ends, what waited goes through, and both sides have the same state.
 * The channel has a splice pending, so that a round signs two fundings.
 *
 * A row is one round, and a few rows share a channel. ASSET_ROUND_CUTS=all runs
 * every row. Without it, the cuts at which one side is done with the round and
 * the other is not (a side stops only where something waits at both), and one
 * row for each other cut that loses nothing sent before it.
 */
import { expect } from 'chai';
import {
	fulfil,
	preimageOf,
	hashOf,
	v2Add,
	withPaymentsSwitch
} from './helpers/asset-payments-round';
import {
	outboxWorld,
	type IOutboxWorld
} from './helpers/asset-payments-outbox';
import { curveOnce } from './helpers/curve-once';

const SIDES = ['the opener', 'the acceptor'];
/** What the author of a round sends in it, and what the other side does. */
const AUTHORS = [
	'layout',
	'authorization',
	'exit',
	'final',
	'batch',
	'first signature',
	'second signature',
	'revocation'
];
const OTHERS = ['acknowledgement', ...AUTHORS.slice(1)];
/** How many of the other direction's messages each of them follows. */
const AUTHORS_FOLLOW = [0, 1, 2, 3, 4, 4, 4, 7];
const OTHERS_FOLLOW = [1, 2, 2, 3, 4, 4, 4, 7];
const ALL = AUTHORS.length;
const CROSSED = 'Error: Another asset update has priority at this height';

interface IRow {
	author: number;
	/** How many messages of the author, and of the other side, arrive. */
	arrive: [number, number];
	/** Whether something waits at the author, and at the other side. */
	waits: [boolean, boolean];
	/** The side that stops in place of the cut. */
	stops?: number;
}

/** Who sends each message, the author (0) or the other side, one after the other. */
const IN_ORDER = [0, 1, 0, 1, 1, 0, 0, 1, 1, 1, 1, 0, 0, 0, 0, 1];
/** Whether a row runs without being asked for. */
const always = ({ author, arrive, waits, stops }: IRow): boolean => {
	const [a, o] = arrive;
	const both = !waits.includes(false);
	if ((a === ALL) !== (o === ALL)) return both || stops === undefined;
	const others = IN_ORDER.slice(0, a + o).filter((from) => from).length;
	return both && stops === undefined && o === others && (a + o) % 2 === author;
};
const rows: IRow[] = [];
for (let a = 0; a <= ALL; a++)
	for (let o = 0; o <= ALL; o++) {
		if (a && AUTHORS_FOLLOW[a - 1] > o) continue;
		if (o && OTHERS_FOLLOW[o - 1] > a) continue;
		for (const own of [true, false])
			for (const others of [true, false])
				for (const stops of [undefined, 0, 1])
					for (const author of [0, 1])
						rows.push({ author, arrive: [a, o], waits: [own, others], stops });
	}
const titleOf = ({ author, arrive: [a, o], waits, stops }: IRow): string => {
	const at = (names: string[], n: number): string =>
		n === ALL ? `after the ${names[n - 1]}` : `before the ${names[n]}`;
	const [own, others] = waits;
	return (
		`${SIDES[author]}'s round, ${at(AUTHORS, a)} from it and ` +
		`${at(OTHERS, o)} to it, ` +
		(own && others
			? 'both wait'
			: own
			? 'it waits'
			: others
			? 'the other side waits'
			: 'nothing waits') +
		(stops === undefined ? '' : `, ${SIDES[stops]} stops`)
	);
};

describe('An asset update round that is cut', function () {
	this.timeout(120_000);
	let shared: IOutboxWorld | undefined;
	/** The payments that are open, by the side that offered them. */
	let open: [bigint[], bigint[]] = [[], []];
	/** What each side is to hear of the other's rounds. */
	let hears: [string[], string[]] = [[], []];
	afterEach(function () {
		// Each step of a round reads the records of all before it, and a side
		// settles up to two payments in a row.
		const old = shared && shared.head(0).nextNumber > 18n;
		if (this.currentTest!.isFailed() || old || open.some((x) => x.length < 2))
			close();
	});
	const close = (): void => {
		shared?.close();
		shared = undefined;
	};
	after(close);

	const paymentOf = (side: number, id: bigint): number => Number(id) * 2 + side;
	const hex8 = (b: Buffer): string => b.toString('hex').slice(0, 8);
	const settle = (side: number): void => {
		const id = open[1 - side].shift()!,
			n = paymentOf(1 - side, id);
		expect(shared!.admit(side, fulfil(id, n))).to.deep.equal({ ok: true });
		hears[1 - side].push(`fulfilled ${id} ${hex8(preimageOf(n))}`);
	};
	const offer = (side: number): void => {
		const id = shared!.nextId(side),
			n = paymentOf(side, id);
		const add = v2Add(id, n, undefined, { amountMsat: 1_000_000n });
		expect(shared!.admit(side, add, id)).to.deep.equal({ ok: true });
		open[side].push(id);
		hears[1 - side].push(`forwarded ${id} 1000000 ${hex8(hashOf(n))}`);
	};
	/** `side` settles the oldest payment of the other side and offers one. */
	const change = (side: number): void => {
		settle(side);
		offer(side);
	};
	const isAsTold = (): void => {
		const sides = [0, 1];
		const heads = sides.map((i) => shared!.head(i));
		expect(heads.map((h) => h.inProgress)).to.deep.equal([
			undefined,
			undefined
		]);
		expect(sides.map((i) => shared!.queued(i))).to.deep.equal([[], []]);
		const [ours, theirs] = heads.map((h) => h.committed!);
		expect(ours.height).to.equal(theirs.height);
		expect(ours.digest).to.equal(theirs.digest);
		const openAt = (who: string): string[] =>
			ours.htlcs
				.filter((h) => h.offeredBy === who)
				.map((h) => String(h.id))
				.sort();
		expect([openAt('local'), openAt('peer')]).to.deep.equal(
			open.map((ids) => ids.map(String).sort())
		);
		for (const i of sides)
			expect([...shared!.rounds[i]].sort(), SIDES[i] + ' heard').to.deep.equal(
				[...hears[i]].sort()
			);
		expect(shared!.errors.flat().filter((e) => e !== CROSSED)).to.deep.equal(
			[]
		);
	};
	const world = async (): Promise<IOutboxWorld> => {
		if (shared) return shared;
		shared = await outboxWorld({ generation: 6, payments: [true, true] });
		open = [[], []];
		hears = [[], []];
		for (const side of [0, 1]) for (let n = 0; n < 3; n++) offer(side);
		await shared.drain();
		isAsTold();
		return shared;
	};
	const run = async ({ author, arrive, waits, stops }: IRow): Promise<void> => {
		const w = await world();
		const sent = [0, 0];
		const [atAuthor, atOther] = waits;
		w.drop[author] = (): boolean => {
			if (!sent[author]++ && atAuthor) change(author);
			return sent[author] > arrive[0];
		};
		const other = 1 - author;
		w.drop[other] = (): boolean => {
			if (!sent[other]++ && atOther) change(other);
			return sent[other] > arrive[1];
		};
		change(author);
		await w.drain();
		// It never heard of the round.
		if (!sent[other] && atOther) {
			change(other);
			await w.drain();
		}
		if (stops !== undefined) w.restart(stops);
		w.deliverAll();
		await w.reconnect();
		isAsTold();
	};

	it('consists of these messages', async () => {
		await withPaymentsSwitch(() =>
			curveOnce(async () => {
				const w = await world();
				for (const author of [0, 1]) {
					w.sent.length = 0;
					change(author);
					await w.drain();
					const names = (side: number): string[] =>
						w.sent
							.filter((m) => m.from === side)
							.map((m) => String(m.phase ?? m.type));
					expect(names(author)).to.deep.equal(
						'0 1 3 2 127 132 132 133'.split(' ')
					);
					expect(names(1 - author)).to.deep.equal(
						'4 1 3 2 127 132 132 133'.split(' ')
					);
					expect(w.sent.map((m) => (m.from === author ? 0 : 1))).to.deep.equal(
						IN_ORDER
					);
				}
				isAsTold();
			})
		);
	});

	const all = process.env.ASSET_ROUND_CUTS === 'all';
	for (const row of all ? rows : rows.filter(always))
		it(titleOf(row), () => withPaymentsSwitch(() => curveOnce(() => run(row))));
});
