/**
 * #2151 Step 6b, contract section 13 A and B5 as amended by v1.1 items 12
 * and 15: the input watches of a released candidate (section 1) and the
 * `conversion-conflict` row's parser and writer (section 2). Each case
 * runs on both pairs: the plain parent (a conversion to an asset) and the
 * asset parent (to bitcoin).
 *
 * The watches are read off a fake chain port on each side. The parser
 * cases read event lists built from a released pair's own rows with
 * `checkedFinalConversions`, the store's strict reader; on the base, where
 * the kind is unknown, each fails at the list that must read.
 */
import { expect } from 'chai';
import sinon from 'sinon';
import { checkedFinalConversions } from '../../src/lightning/storage/final-conversion-exits';
import { scratch } from './helpers/channel-type-pairs';
import {
	candidateTxidOf,
	fundingPair,
	giverSide,
	startFunding
} from './helpers/conversion-funding';
import {
	PAIR_HEIGHT,
	stubGiverCoin,
	stubTakerCoin
} from './helpers/conversion-managers';
import { conversionEvents } from './helpers/conversion-signing';
import { settleLong, type IExitPair } from './helpers/conversion-two-exits';
import {
	adoptBoth,
	DIRECTION,
	lockRun,
	PAIRS,
	type ILockRun
} from './helpers/conversion-lock';
import { digestOf, revertSide } from './helpers/conversion-revert';
import {
	CONFLICT_BASE_TEXTS,
	CONFLICT_HEIGHT,
	conflictOptions,
	conflictPair,
	conflictReader,
	conflictRows,
	conflictModule,
	conflictTx,
	factsOf,
	FakeChainPort,
	inputsOf,
	writeConflict,
	type IArmedWatch,
	type IConflictPair
} from './helpers/conversion-conflict';

type Row = Record<string, unknown>;
const INVALID = 'throws: ' + CONFLICT_BASE_TEXTS.invalidExits;
const BLOCK = 'ab'.repeat(32);

/** The strict reader over `events`: 'ok' or 'throws: <message>'. */
function reads(events: readonly unknown[]): string {
	try {
		checkedFinalConversions(events);
		return 'ok';
	} catch (e) {
		return 'throws: ' + (e instanceof Error ? e.message : String(e));
	}
}

/** The watches side i should hold: each non-shared input, its coin's txid and script (v1.1 item 12). */
function expectedWatches(
	x: Pick<IExitPair, 'p' | 'cand'>,
	i: 0 | 1
): IArmedWatch[] {
	const f = factsOf(x, i);
	const coins = [stubGiverCoin(), stubTakerCoin()];
	return inputsOf(x, i).map((n): IArmedWatch => {
		const input = f.unsigned.ins[n];
		const coin = coins.find((c): boolean => c.getHash().equals(input.hash));
		expect(coin, 'fixture: input ' + n + ' is a stub coin').to.not.equal(
			undefined
		);
		const script = Buffer.from(coin!.outs[input.index].script).toString('hex');
		expect(
			f.scripts[n],
			"fixture: the release's script is the coin's"
		).to.equal(script);
		return {
			id: x.p.id,
			candidate: x.cand,
			txid: coin!.getId(),
			vout: input.index,
			script,
			inputIndex: n
		};
	});
}

/** A lock run with a fake port on each side (section 13). */
async function portedLockRun(
	s: ReturnType<typeof scratch>,
	kind: 'plain' | 'asset'
): Promise<ILockRun & Pick<IConflictPair, 'ports'>> {
	const ports: IConflictPair['ports'] = [
		new FakeChainPort(),
		new FakeChainPort()
	];
	const handles: IConflictPair['handles'] = [undefined, undefined];
	const r = await lockRun(s, kind, conflictOptions(ports, handles, {}));
	return { ...r, ports };
}

/** The rows of one side of a released pair, as the parser cases build on them. */
interface ISideRows {
	base: Row[];
	digest: string;
	conflict(fields?: Row): Row;
	reverted: Row;
	local: Row;
	peer: Row;
	confirmed: Row;
}

function sideRows(x: IExitPair, i: 0 | 1, conflict: string): ISideRows {
	const all = conversionEvents(x.p.stores[i], x.p.id).map(
		(e): Row => ({ ...(e as unknown as Row) })
	);
	const released = all.findIndex(
		(e): boolean => e.kind === 'conversion-released'
	);
	expect(released, 'side ' + i + ' has its release').to.be.at.least(0);
	const digest = digestOf(x, i);
	const index = inputsOf(x, i)[0];
	const minimumDepth = (
		all.find((e): boolean => e.kind === 'conversion-exits') as {
			candidate: { minimumDepth: number };
		}
	).candidate.minimumDepth;
	const terms = {
		channelId: x.p.id,
		txid: x.cand,
		outputIndex: x.candIndex,
		finalDigest: digest,
		minimumDepth
	};
	return {
		base: all.slice(0, released + 1),
		digest,
		conflict: (fields: Row = {}): Row => ({
			kind: 'conversion-conflict',
			digest,
			conflictTxid: conflict,
			inputIndex: index,
			height: CONFLICT_HEIGHT,
			...fields
		}),
		reverted: {
			kind: 'conversion-reverted',
			digest,
			conflictTxid: conflict,
			inputIndex: index,
			height: CONFLICT_HEIGHT
		},
		local: {
			kind: 'conversion-lock',
			digest,
			event: { kind: 'local', blockHash: BLOCK, terms },
			blockHeight: PAIR_HEIGHT + 1
		},
		peer: { kind: 'conversion-lock', digest, event: { kind: 'peer', terms } },
		confirmed: {
			kind: 'conversion-confirmed',
			digest,
			txid: x.cand,
			blockHash: BLOCK
		}
	};
}

describe('Asset conversion conflict 1 (#2151 Step 6b, A and B5: the input watches and the row)', function () {
	this.timeout(150000);
	const s = scratch('conversion-conflict-1-');
	after(() => s.release());
	afterEach(() => sinon.restore());

	it('A6. the chain port is kept on the manager under one symbol that is not enumerable (section 1)', () => {
		const manager: object = {};
		conflictModule().attachConversionChain(
			manager as never,
			new FakeChainPort()
		);
		const slots = Object.getOwnPropertySymbols(manager);
		expect(
			slots.map(
				(k): boolean | undefined =>
					Object.getOwnPropertyDescriptor(manager, k)?.enumerable
			),
			'one slot, not enumerable'
		).to.deep.equal([false]);
		expect(Object.keys(manager), 'no key').to.deep.equal([]);
		expect(
			Object.getOwnPropertySymbols({ ...manager }),
			'a spread copies no slot'
		).to.deep.equal([]);
	});

	for (const kind of PAIRS)
		describe(`${kind} parent (${DIRECTION[kind]})`, () => {
			it("A1. at the hand-off each side watches exactly its release's non-shared inputs, each with its coin's display txid, vout and script, never the shared input (section 1, v1.1 item 12)", async () => {
				const ports: IConflictPair['ports'] = [
					new FakeChainPort(),
					new FakeChainPort()
				];
				const p = await fundingPair(
					s,
					kind,
					conflictOptions(ports, [undefined, undefined], {})
				);
				const G = giverSide(p);
				await startFunding(p, 0);
				const cand = candidateTxidOf(p.stores[G], p.id);
				for (const i of [0, 1] as const) {
					const want = expectedWatches({ p, cand }, i);
					expect(want, 'fixture: side ' + i + ' has a non-shared input').to.not
						.be.empty;
					expect(
						ports[i]!.armedFor(p.id),
						'side ' + i + ' (' + (i === G ? 'giver' : 'taker') + ')'
					).to.deep.equal(want);
					expect(
						ports[i]!.watches.map((w): number => w.inputIndex),
						'side ' + i + ': never the shared input'
					).to.not.include(factsOf({ p }, i).sharedIndex);
				}
			});

			it('A2. after both sides restart, restoreFinalOpeningBroadcasts arms the same watches again, and nothing before it (section 1)', async () => {
				const x = await conflictPair(s, kind);
				for (const i of [x.G, x.K]) {
					const port = x.ports[i]!;
					await x.p.restart(i, (): void => {
						port.armed.clear();
						port.watches.length = 0;
					});
				}
				for (const i of [x.G, x.K])
					expect(
						x.ports[i]!.armedFor(x.p.id),
						'side ' + i + ': nothing before the restore'
					).to.deep.equal([]);
				for (const i of [x.G, x.K]) {
					x.p.managers[i].restoreFinalOpeningBroadcasts();
					await settleLong(x.p);
					expect(
						x.ports[i]!.armedFor(x.p.id),
						'side ' + i + ' after the restore'
					).to.deep.equal(expectedWatches(x, i));
				}
			});

			it("A3. after a restart a reverted digest arms nothing while the live release's inputs are watched; after a confirmed adoption a restart arms nothing (section 1, v1.1 item 9)", async () => {
				const x = await conflictPair(s, kind);
				expect(await revertSide(x, x.G), 'the giver reverts').to.equal('ok');
				await settleLong(x.p);
				for (const i of [x.G, x.K]) {
					const port = x.ports[i]!;
					await x.p.restart(i, (): void => {
						port.armed.clear();
						port.watches.length = 0;
					});
					x.p.managers[i].restoreFinalOpeningBroadcasts();
					await settleLong(x.p);
				}
				expect(
					x.ports[x.K]!.armedFor(x.p.id),
					"the taker's live release (positive control)"
				).to.deep.equal(expectedWatches(x, x.K));
				expect(
					x.ports[x.G]!.watches,
					"the giver's reverted digest"
				).to.deep.equal([]);

				const r = await portedLockRun(s, kind);
				for (const i of [r.G, r.K])
					expect(
						r.ports[i]!.armedFor(r.p.id),
						'side ' + i + ' before the adoption (positive control)'
					).to.deep.equal(expectedWatches(r, i));
				await adoptBoth(r);
				for (const i of [r.G, r.K]) {
					const port = r.ports[i]!;
					await r.p.restart(i, (): void => {
						port.armed.clear();
						port.watches.length = 0;
					});
					r.p.managers[i].handleNewBlock(r.chain.tipHeight);
					r.p.managers[i].restoreFinalOpeningBroadcasts();
					await settleLong(r.p);
					expect(
						port.watches,
						'side ' + i + ' after the adoption'
					).to.deep.equal([]);
				}
			});

			it('A4. the watches are dropped at the revert and at the confirmation (section 1)', async () => {
				const x = await conflictPair(s, kind);
				for (const i of [x.G, x.K]) {
					const port = x.ports[i]!;
					expect(port.armedFor(x.p.id), 'side ' + i + ' watches').to.not.be
						.empty;
					expect(await revertSide(x, i), 'side ' + i + ' reverts').to.equal(
						'ok'
					);
					await settleLong(x.p);
					expect(
						port.unwatches,
						'side ' + i + ': unwatched at the revert'
					).to.deep.include({ id: x.p.id, candidate: x.cand });
					expect(
						port.armedFor(x.p.id),
						'side ' + i + ': none left after the revert'
					).to.deep.equal([]);
				}

				const r = await portedLockRun(s, kind);
				await adoptBoth(r);
				for (const i of [r.G, r.K]) {
					expect(
						r.ports[i]!.unwatches,
						'side ' + i + ': unwatched at the confirmation'
					).to.deep.include({ id: r.p.id, candidate: r.cand });
					expect(
						r.ports[i]!.armedFor(r.p.id),
						'side ' + i + ': none left after the confirmation'
					).to.deep.equal([]);
				}
			});

			it('B5a. the parser takes conversion-conflict after the release with exactly its keys, a 32-byte conflict other than the candidate, a non-shared input of the release and a height of at least 1, repeated; never before the release, after conversion-reverted or after conversion-confirmed (section 2)', async () => {
				const x = await conflictPair(s, kind);
				const other = conflictTx(x).getId();
				for (const [who, i] of [
					['giver', x.G],
					['taker', x.K]
				] as const) {
					const r = sideRows(x, i, other);
					const f = factsOf(x, i);
					expect(reads(r.base), who + ': the release reads').to.equal('ok');
					expect(reads([...r.base, r.conflict()]), who + ': the row').to.equal(
						'ok'
					);
					expect(
						reads([
							...r.base,
							r.conflict(),
							r.conflict({ height: CONFLICT_HEIGHT + 1 })
						]),
						who + ': a repeat'
					).to.equal('ok');
					expect(
						reads([...r.base, r.conflict(), r.reverted]),
						who + ': the revert after the row'
					).to.equal('ok');
					expect(
						reads([...r.base, r.peer, r.conflict()]),
						who + ': after a peer lock row'
					).to.equal('ok');
					expect(
						reads([...r.base, r.conflict({ height: 1 })]),
						who + ': a height of 1'
					).to.equal('ok');
					const bad: [string, Row[]][] = [
						[
							'before the release',
							[
								...r.base.filter(
									(e): boolean => e.kind !== 'conversion-released'
								),
								r.conflict()
							]
						],
						['after the revert', [...r.base, r.reverted, r.conflict()]],
						[
							'after the confirmation',
							[...r.base, r.local, r.peer, r.confirmed, r.conflict()]
						],
						['an extra key', [...r.base, { ...r.conflict(), extra: 1 }]],
						[
							'no height',
							[
								...r.base,
								(({ height: _h, ...rest }): Row => rest)(r.conflict())
							]
						],
						[
							'no inputIndex',
							[
								...r.base,
								(({ inputIndex: _n, ...rest }): Row => rest)(r.conflict())
							]
						],
						[
							'a 31-byte conflict',
							[...r.base, r.conflict({ conflictTxid: other.slice(2) })]
						],
						[
							'the candidate as its conflict',
							[...r.base, r.conflict({ conflictTxid: x.cand })]
						],
						[
							'the shared input',
							[...r.base, r.conflict({ inputIndex: f.sharedIndex })]
						],
						[
							'an input the candidate lacks',
							[...r.base, r.conflict({ inputIndex: 7 })]
						],
						['a height of 0', [...r.base, r.conflict({ height: 0 })]],
						['a height of 1.5', [...r.base, r.conflict({ height: 1.5 })]]
					];
					for (const [what, rows] of bad)
						expect(reads(rows), who + ': ' + what).to.equal(INVALID);
				}
			});

			it('B5b. the writer mirrors the parser, skips an identical repeat, keeps the last row, and refuses a reverted digest with "Conversion exits were reverted" (section 2, v1.1 item 15)', async () => {
				const x = await conflictPair(s, kind);
				const tx = conflictTx(x);
				const index = inputsOf(x, x.G)[0];
				const conflict = {
					txid: tx.getId(),
					inputIndex: index,
					height: CONFLICT_HEIGHT
				};
				for (const i of [x.G, x.K]) {
					const f = factsOf(x, i);
					const read = (): unknown =>
						conflictReader(x.p.stores[i])(x.p.id, digestOf(x, i));
					expect(read(), 'side ' + i + ': no row yet').to.equal(undefined);
					expect(
						writeConflict(x, i, conflict),
						'side ' + i + ': the row'
					).to.equal('ok: true');
					expect(
						writeConflict(x, i, conflict),
						'side ' + i + ': an identical repeat'
					).to.equal('ok: false');
					expect(conflictRows(x, i), 'side ' + i + ': one row').to.have.length(
						1
					);
					const later = { ...conflict, height: CONFLICT_HEIGHT + 1 };
					expect(
						writeConflict(x, i, later),
						'side ' + i + ': a later row'
					).to.equal('ok: true');
					expect(read(), 'side ' + i + ': the last row wins').to.deep.equal(
						later
					);
					for (const [what, c] of [
						['the shared input', { ...conflict, inputIndex: f.sharedIndex }],
						['an input the candidate lacks', { ...conflict, inputIndex: 7 }],
						['the candidate as its conflict', { ...conflict, txid: x.cand }],
						['a height of 0', { ...conflict, height: 0 }]
					] as const)
						expect(writeConflict(x, i, c), 'side ' + i + ': ' + what).to.equal(
							INVALID
						);
					expect(conflictRows(x, i), 'side ' + i + ': two rows').to.have.length(
						2
					);
				}
				expect(await revertSide(x, x.G), 'the giver reverts').to.equal('ok');
				expect(
					writeConflict(x, x.G, { ...conflict, height: CONFLICT_HEIGHT + 2 }),
					'a reverted digest'
				).to.equal('throws: Conversion exits were reverted');
			});

			it('A5. with no chain port attached, the hand-off, a restart and restoreFinalOpeningBroadcasts report nothing (section 1, section 11)', async () => {
				let marks: [number, number] = [0, 0];
				const x = await conflictPair(s, kind, {}, [false, false], (p): void => {
					marks = [p.errors[0].length, p.errors[1].length];
				});
				expect(x.ports, 'fixture: no port on either side').to.deep.equal([
					undefined,
					undefined
				]);
				for (const i of [x.G, x.K]) {
					await x.p.restart(i);
					x.p.managers[i].restoreFinalOpeningBroadcasts();
					await settleLong(x.p);
				}
				for (const i of [0, 1] as const)
					expect(
						x.p.errors[i].slice(marks[i]),
						'side ' + i + ' reports nothing'
					).to.deep.equal([]);
			});
		});
});
