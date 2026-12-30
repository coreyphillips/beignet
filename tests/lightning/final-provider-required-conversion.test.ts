/**
 * What a final wallet's start with no extension answers after each record of
 * a conversion, from its first to its last (#2403).
 *
 * Two real wallets run each conversion, and a start is asked inside every
 * append, so no record is passed over (`walkRecords`). The tables name every
 * record a side writes, in order, with two answers: for a switch to an
 * asset, whose channel holds bitcoin until then, and for a switch to
 * bitcoin, whose channel holds the asset until then.
 *
 * - Until `conversion-released` this side signed nothing for the new
 *   funding, so only the channel's current type counts.
 * - From it on the new funding can confirm without this side.
 * - A switch to bitcoin is over once the host took the units out of it
 *   (`conversion-confirmed`), not at the adoption (`channel-type`).
 */
import { expect } from 'chai';
import { Transaction } from 'bitcoinjs-lib';
import { SqliteStorage } from '../../src/lightning/storage/sqlite-storage';
import { scratch } from './helpers/channel-type-pairs';
import { bumped, bumpPair } from './helpers/conversion-bump';
import {
	cancelled,
	cancelPair,
	cancelPortOf,
	sleep
} from './helpers/conversion-cancel';
import { twoCoins, writeConflict } from './helpers/conversion-conflict';
import { startFunding } from './helpers/conversion-funding';
import { lockRun, lockSide, type PairKind } from './helpers/conversion-lock';
import {
	conversionPair,
	PAIR_HEIGHT,
	type IConversionPair
} from './helpers/conversion-managers';
import { conflictOf, revertBoth } from './helpers/conversion-revert';
import {
	closeLadder,
	stuckRun,
	stuckVerdict
} from './helpers/conversion-stuck';
import {
	candidateTx,
	exitOn,
	parentOutpoint,
	settleLong,
	spent
} from './helpers/conversion-two-exits';
import {
	startAnswer,
	walkRecords,
	type RecordStep,
	type StartAnswer
} from './helpers/final-start';

/** A record, with the answer in a switch to an asset and in one to bitcoin. */
type Row = [record: string, toAsset: StartAnswer, toBitcoin: StartAnswer];
type Walk = ReturnType<typeof walkRecords>;
/** The side that gives the asset or its price first, and the other. */
interface IEnd {
	p: IConversionPair;
	G: 0 | 1;
}

interface IWorld {
	name: string;
	run(kind: PairKind, built: Walk['built']): Promise<IEnd>;
	giver: Row[];
	taker: Row[];
}

const AGREED: Row[] = [
	['conversion-attempt', 'starts', 'refused'],
	['conversion-exits', 'starts', 'refused'],
	['funding-reserved', 'starts', 'refused']
];
const RELEASED: Row[] = [
	...AGREED,
	['conversion-released', 'refused', 'refused']
];
const FUNDED: Row[] = [
	...RELEASED,
	['conversion-funded', 'refused', 'refused']
];
/** From the adoption on, for either side. */
const ADOPTED: Row[] = [
	['channel-type', 'refused', 'refused'],
	['conversion-withdrawn', 'refused', 'refused'],
	['conversion-confirmed', 'refused', 'starts'],
	// The adopted funding left the chain again.
	['conversion-lock reconcile', 'refused', 'refused'],
	['conversion-stuck', 'refused', 'refused'],
	['conversion-revert-told', 'refused', 'refused']
];
const DROPPED: Row[] = [
	['conversion-dropped', 'starts', 'refused'],
	['conversion-withdrawn', 'starts', 'refused'],
	['conversion-told', 'starts', 'refused']
];
const REVERTED: Row[] = [
	['conversion-reverted', 'starts', 'refused'],
	['conversion-withdrawn', 'starts', 'refused'],
	['conversion-revert-told', 'starts', 'refused'],
	// The funding that was given up confirmed all the same.
	['conversion-reverted-confirmed', 'refused', 'refused']
];
const PARENT_CLOSED: Row[] = [
	['conversion-parent-closed', 'starts', 'refused'],
	['conversion-withdrawn', 'starts', 'refused'],
	['conversion-revert-told', 'starts', 'refused']
];
const REFUSED: Row[] = [
	['conversion-adoption-refused', 'refused', 'refused'],
	['conversion-refused-left', 'refused', 'refused']
];

describe('A final wallet stopped inside a conversion needs its extension only while an asset is at stake (#2403)', function () {
	this.timeout(120000);
	const s = scratch('final-provider-conversion-');
	afterEach((): void => s.release());

	const worlds: IWorld[] = [
		{
			name: 'given up before anything was signed',
			run: async (kind, built): Promise<IEnd> => {
				const p = await conversionPair(s, kind, { built });
				await startFunding(p);
				return { p, G: p.opener };
			},
			giver: [...AGREED, ...DROPPED],
			taker: [...AGREED.slice(0, 2), ...DROPPED]
		},
		{
			name: 'signed by one side only',
			run: (kind, built): Promise<IEnd> =>
				cancelPair(s, kind, { built }, { shape: 'unreleased' }),
			giver: RELEASED,
			taker: AGREED.slice(0, 2)
		},
		{
			name: 'unanswered',
			run: async (kind, built): Promise<IEnd> => {
				const x = await cancelPair(
					s,
					kind,
					{ built },
					{ shape: 'taker-held', giverReplyMs: 30, holdFinds: true }
				);
				const port = cancelPortOf(x, x.G);
				port.findAnswer = (): Promise<Buffer | null> =>
					Promise.reject(new Error('fixture: lookup down'));
				port.open();
				await sleep(80);
				await settleLong(x.p);
				return x;
			},
			giver: [...RELEASED, ['conversion-unanswered', 'refused', 'refused']],
			taker: RELEASED
		},
		{
			name: 'adopted and confirmed, then lost from the chain for good',
			run: async (kind, built): Promise<IEnd> => {
				const r = await stuckRun(s, kind, { built });
				for (const i of [0, 1] as const) stuckVerdict(r, i);
				await settleLong(r.p);
				return r;
			},
			giver: [
				...FUNDED,
				['conversion-lock local', 'refused', 'refused'],
				['conversion-lock peer', 'refused', 'refused'],
				...ADOPTED
			],
			taker: [
				...RELEASED,
				['conversion-lock peer', 'refused', 'refused'],
				['conversion-lock local', 'refused', 'refused'],
				...ADOPTED
			]
		},
		{
			name: 'bumped, cancelled and reverted, its funding confirmed after that',
			run: async (kind, built): Promise<IEnd> => {
				const x = await bumpPair(s, kind, { built });
				await bumped(x, x.G);
				await cancelled(x, x.G);
				expect(writeConflict(x, x.G, conflictOf(x, x.G))).to.equal('ok: true');
				await revertBoth(x);
				for (const i of [x.G, x.K])
					spent(x, i, candidateTx(x), PAIR_HEIGHT + 20, parentOutpoint(x));
				await settleLong(x.p);
				return x;
			},
			giver: [
				...FUNDED,
				['conversion-bumped', 'refused', 'refused'],
				['conversion-cancelled', 'refused', 'refused'],
				['conversion-conflict', 'refused', 'refused'],
				...REVERTED
			],
			taker: [...RELEASED, ...REVERTED]
		},
		{
			name: 'ended by a force close on the old funding',
			run: async (kind, built): Promise<IEnd> => {
				const x = await cancelPair(
					s,
					kind,
					{ built },
					{ shape: 'taker-held', prepare: twoCoins, giverReplyMs: 3_600_000 }
				);
				const close = Transaction.fromBuffer(exitOn(x, x.K, x.parent));
				await closeLadder(x, close, PAIR_HEIGHT + 8, [1, 2, 3, 4, 5, 6]);
				return x;
			},
			giver: [...RELEASED, ...PARENT_CLOSED],
			taker: [...RELEASED, ...PARENT_CLOSED]
		},
		{
			name: 'confirmed and refused at its adoption, then gone from the chain',
			run: async (kind, built): Promise<IEnd> => {
				const r = await lockRun(s, kind, { built });
				for (const store of r.p.stores)
					for (const name of [
						'checkFinalChannelType',
						'appendFinalChannelType'
					])
						Object.assign(store, {
							[name]: (): never => {
								throw new Error('planted rule refusal');
							}
						});
				for (const i of [r.G, r.K]) await lockSide(r, i);
				r.chain.vanish(r.cand);
				r.chain.extend(r.chain.tipHeight + 1);
				for (const i of [r.G, r.K]) await lockSide(r, i, { height: undefined });
				await settleLong(r.p);
				return r;
			},
			giver: [...FUNDED, ...REFUSED],
			taker: [...RELEASED, ...REFUSED]
		}
	];

	/** A table as a walk reads it; the adoption's record names the new type. */
	const steps = (rows: Row[], kind: PairKind): RecordStep[] =>
		rows.map(([record, toAsset, toBitcoin]): RecordStep => {
			const adoption = kind === 'plain' ? ' asset' : ' plain';
			return [
				record === 'channel-type' ? record + adoption : record,
				kind === 'plain' ? toAsset : toBitcoin
			];
		});

	for (const { name, run, giver, taker } of worlds)
		for (const kind of ['plain', 'asset'] as const)
			it(`a switch to ${
				kind === 'plain' ? 'an asset' : 'bitcoin'
			}, ${name}`, async (): Promise<void> => {
				const walk = walkRecords();
				let end: IEnd;
				try {
					end = await run(kind, walk.built);
				} finally {
					walk.stop();
				}
				const { p, G } = end;
				const K = (1 - G) as 0 | 1;
				expect(walk.steps[G], 'the giver').to.deep.equal(steps(giver, kind));
				expect(walk.steps[K], 'the taker').to.deep.equal(steps(taker, kind));
				// The next process reads the same from the wallet's file.
				for (const i of [0, 1] as const) {
					const { name: file } = (
						p.stores[i] as unknown as { db: { name: string } }
					).db;
					p.stores[i].close();
					const again = SqliteStorage.openFinalWallet(file, p.bindings![i]);
					try {
						expect(startAnswer(again, p.roots[i]), 'reopened').to.equal(
							walk.steps[i].at(-1)![1]
						);
					} finally {
						again.close();
					}
				}
			});
});
