/**
 * #2151 Step 6d, contract section 15 M1, O1, O2 and W1 to W3: member 16's
 * gate (section 1), the release's `localOutputs` (section 2 as M1 amends
 * it) and the `conversion-bumped` row (section 3 as M3 amends it: one row
 * per digest). The parser cases run on lists built from each side's own
 * scope, as 6c1's W cases do. "Both" cases run on the plain parent (a
 * conversion to an asset) and the asset parent (to bitcoin).
 */
import { expect } from 'chai';
import sinon from 'sinon';
import * as bitcoin from 'bitcoinjs-lib';
import { Feature } from '../../src/lightning/features/flags';
import { checkedFinalConversions } from '../../src/lightning/storage/final-conversion-exits';
import {
	completeRecoveryHost,
	finalTestNode,
	type IFinalTestNode
} from './helpers/asset-conversion-node';
import { scratch } from './helpers/channel-type-pairs';
import { completeAssetConversionHost } from './helpers/conversion-modules';
import {
	PAIR_HEIGHT,
	stubBumpTransaction,
	stubCancelTransaction,
	type IStubCancelInput
} from './helpers/conversion-managers';
import { plant } from './helpers/conversion-funding';
import { conversionEvents } from './helpers/conversion-signing';
import { DIRECTION, PAIRS } from './helpers/conversion-lock';
import { digestOf, revertSide } from './helpers/conversion-revert';
import { settleLong, type IExitPair } from './helpers/conversion-two-exits';
import {
	CONFLICT_HEIGHT,
	factsOf,
	twoCoins,
	writeLocalLockRow
} from './helpers/conversion-conflict';
import { cancelPair, hostCoin, coinInput } from './helpers/conversion-cancel';
import { writeParentClosed } from './helpers/conversion-stuck';
import {
	BUMP_BASE_TEXTS,
	BUMP_TEXTS,
	bumpCallsOf,
	bumpOn,
	bumpPair,
	bumpRows,
	candidateOutput,
	localOutputsOf,
	readBump,
	rebroadcastChildOf,
	writeBump
} from './helpers/conversion-bump';

type Row = Record<string, unknown>;
const INVALID = 'throws: ' + BUMP_BASE_TEXTS.invalidExits;
const BLOCK = 'ab'.repeat(32);
const FEE = '4660';
const RATE = 5000;

/** Section 2's shapes as M1 amends them (probe R1), by pair, layout and role. */
const SHAPES = {
	plain: { one: { giver: [1], taker: [] }, two: { giver: [1], taker: [2] } },
	asset: { one: { giver: [2], taker: [] }, two: { giver: [3], taker: [2] } }
} as const;

/** The strict reader over `events`: 'ok' or 'throws: <message>'. */
function reads(events: readonly unknown[]): string {
	try {
		checkedFinalConversions(events);
		return 'ok';
	} catch (e) {
		return 'throws: ' + (e instanceof Error ? e.message : String(e));
	}
}

/** A child of side i's candidate over `inputs`, at a fixed fee per `salt`. */
function childTx(inputs: IStubCancelInput[], salt = 0): bitcoin.Transaction {
	return stubBumpTransaction(inputs, {
		candidateFeeSats: 1800n,
		candidateWeight: 848,
		feeratePerKw: RATE,
		fee: (t): bigint => BigInt(t.virtualSize() * 20 + salt)
	}).transaction;
}

/** Side i's own candidate output of the two-coin layout (section 2's shapes). */
const ownOutput = (x: IExitPair, i: 0 | 1): number =>
	SHAPES[x.kind].two[i === x.G ? 'giver' : 'taker'][0];

/** Side i's rows through its release (the giver's through its funded row) and the rows the cases add. */
interface ISideRows {
	release: Row[];
	base: Row[];
	bumped(fields?: Row): Row;
	reverted: Row;
	revertTold: Row;
	revertedConfirmed: Row;
	conflict: Row;
	unanswered: Row;
	local: Row;
	peer: Row;
	reconcile: Row;
	confirmed: Row;
	parentClosed: Row;
	stuck: Row;
	cancelled: Row;
}

function sideRows(x: IExitPair, i: 0 | 1, tx: bitcoin.Transaction): ISideRows {
	const all = conversionEvents(x.p.stores[i], x.p.id).map(
		(e): Row => JSON.parse(JSON.stringify(e)) as Row
	);
	const released = all.findIndex(
		(e): boolean => e.kind === 'conversion-released'
	);
	expect(released, 'side ' + i + ' has its release').to.be.at.least(0);
	const funded = all.findIndex((e): boolean => e.kind === 'conversion-funded');
	if (i === x.G)
		expect(funded, 'fixture: the giver is funded').to.be.above(released);
	const digest = digestOf(x, i);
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
	const f = factsOf(x, i);
	const index = f.localInputs[0] ?? f.peerInputs[0];
	const conflictId = 'c1'.repeat(32);
	const conflict = {
		digest,
		conflictTxid: conflictId,
		inputIndex: index,
		height: CONFLICT_HEIGHT
	};
	const reserved = f.localInputs.map(
		(n): IStubCancelInput => ({
			txid: Buffer.from(f.unsigned.ins[n].hash).reverse().toString('hex'),
			vout: f.unsigned.ins[n].index,
			script: Buffer.from(f.scripts[n], 'hex'),
			value: BigInt(f.values[n])
		})
	);
	const cancel = reserved.length
		? stubCancelTransaction(reserved, {
				candidateFeeSats: 1800n,
				feeratePerKw: 1000
		  }).transaction.toHex()
		: '';
	return {
		release: all.slice(0, released + 1),
		base: all.slice(0, (i === x.G ? funded : released) + 1),
		bumped: (fields: Row = {}): Row => ({
			kind: 'conversion-bumped',
			digest,
			transaction: tx.toHex(),
			fee: FEE,
			feeratePerKw: RATE,
			...fields
		}),
		reverted: { kind: 'conversion-reverted', ...conflict },
		revertTold: { kind: 'conversion-revert-told', digest },
		revertedConfirmed: {
			kind: 'conversion-reverted-confirmed',
			digest,
			txid: x.cand,
			height: CONFLICT_HEIGHT + 1
		},
		conflict: { kind: 'conversion-conflict', ...conflict },
		unanswered: { kind: 'conversion-unanswered', digest },
		local: {
			kind: 'conversion-lock',
			digest,
			event: { kind: 'local', blockHash: BLOCK, terms },
			blockHeight: PAIR_HEIGHT + 1
		},
		peer: { kind: 'conversion-lock', digest, event: { kind: 'peer', terms } },
		reconcile: {
			kind: 'conversion-lock',
			digest,
			event: { kind: 'reconcile', terms }
		},
		confirmed: {
			kind: 'conversion-confirmed',
			digest,
			txid: x.cand,
			blockHash: BLOCK
		},
		parentClosed: {
			kind: 'conversion-parent-closed',
			digest,
			closeTxid: 'c2'.repeat(32),
			height: CONFLICT_HEIGHT
		},
		stuck: { kind: 'conversion-stuck', ...conflict },
		cancelled: {
			kind: 'conversion-cancelled',
			digest,
			transaction: cancel,
			cause: 'operator',
			fee: '1911'
		}
	};
}

/** `rows` with the release's funding changed by `edit`. */
function withFunding(rows: Row[], edit: (f: Row) => void): Row[] {
	return rows.map((e): Row => {
		if (e.kind !== 'conversion-released') return e;
		const copy = JSON.parse(JSON.stringify(e)) as Row;
		edit(copy.funding as Row);
		return copy;
	});
}

describe('Asset conversion bump 1 (#2151 Step 6d, M1, O and W1 to W3: member 16, the outputs and the row)', function () {
	this.timeout(150000);
	const s = scratch('conversion-bump-1-');
	after(() => s.release());
	afterEach(() => sinon.restore());

	describe('M1. the gate (section 1)', () => {
		const nodes: IFinalTestNode[] = [];
		after(() => {
			for (const n of nodes) n.close();
		});
		const complete = (host: unknown): boolean =>
			completeAssetConversionHost()(host);
		const bits = (host?: unknown): boolean[] => {
			const n = finalTestNode(6, host ? { host: host as never } : {});
			nodes.push(n);
			const local = n.node.getLocalFeatures();
			return [
				local.hasBit(Feature.OPTION_ASSET_CONVERSION),
				local.hasBit(Feature.OPTION_ASSET_CONVERSION + 1)
			];
		};

		it('M1a. a host without signConversionBump is complete and a generation 6 node over it sets bit 463, as one with it does; without member 15 neither (section 1, the gate part: a guard, green at the base, its control M1b)', () => {
			const host = completeRecoveryHost() as unknown as Record<string, unknown>;
			expect(host.signConversionBump, 'fixture: no member 16').to.equal(
				undefined
			);
			expect(complete(host), 'complete without member 16').to.equal(true);
			expect(bits(host), 'without member 16').to.deep.equal([false, true]);
			const withBump = {
				...host,
				signConversionBump: async (): Promise<never> => {
					throw new Error('never asked');
				}
			};
			expect(complete(withBump), 'complete with member 16').to.equal(true);
			expect(bits(withBump), 'with member 16').to.deep.equal([false, true]);
			expect(
				bits(completeRecoveryHost([], 'signConversionCancel')),
				'control: without member 15'
			).to.deep.equal([false, false]);
		});

		it('M1b. a pair whose giver host lacks member 16, rebuilt over it, keeps the conversion offered; its bump refuses noMember and asks nothing (section 1, section 4.2 check 2)', async () => {
			const x = await bumpPair(s, 'plain');
			delete (x.p.dualFunding[x.G] as unknown as Record<string, unknown>)
				.signConversionBump;
			x.p.crash(x.G);
			await x.p.reconnect();
			await settleLong(x.p);
			const casts = x.p.broadcasts[x.G].length;
			expect(await bumpOn(x, x.G), 'noMember').to.deep.equal({
				error: BUMP_TEXTS.noMember
			});
			await settleLong(x.p);
			expect(bumpCallsOf(x, x.G), 'no host call').to.deep.equal([]);
			expect(bumpRows(x, x.G), 'no row').to.deep.equal([]);
			expect(x.p.broadcasts[x.G].length, 'no broadcast').to.equal(casts);
			const offered = (
				x.p.managers[x.G] as unknown as {
					assetConversion: { offered: boolean };
				}
			).assetConversion.offered;
			expect(offered, 'the conversion is still offered').to.equal(true);
		});
	});

	for (const kind of PAIRS)
		describe(`${kind} parent (${DIRECTION[kind]})`, () => {
			it("O1. each release records localOutputs as section 2's shapes list them: only this side's change with no asset units, the asset pair's withdrawal never, one coin and two coins (section 2, M1)", async () => {
				for (const layout of ['one', 'two'] as const) {
					const x = await cancelPair(
						s,
						kind,
						{},
						layout === 'two' ? { prepare: twoCoins } : {}
					);
					expect(
						[localOutputsOf(x, x.G), localOutputsOf(x, x.K)],
						layout + ' coin: giver, taker'
					).to.deep.equal([
						[...SHAPES[kind][layout].giver],
						[...SHAPES[kind][layout].taker]
					]);
					if (kind === 'asset') {
						// The withdrawal is the giver's output 1 by parity, never listed.
						const f = factsOf(x, x.G);
						expect(
							f.unsigned.outs[1].value,
							'fixture: output 1 is the 1,000-sat withdrawal'
						).to.equal(1000);
					}
				}
			});

			it('O2. a release whose localOutputs repeats an index, is out of range, names the funding output, is not an array or holds a non-integer reads invalid; one without it still reads (section 2)', async () => {
				const x = await bumpPair(s, kind);
				const own = SHAPES[kind].one.giver[0];
				const r = sideRows(x, x.G, childTx([candidateOutput(x, x.G, own)]));
				const funding = factsOf(x, x.G);
				const fundingIndex = (
					r.release.find((e): boolean => e.kind === 'conversion-released')!
						.funding as { fundingIndex: number }
				).fundingIndex;
				expect(reads(r.base), 'fixture: the release reads').to.equal('ok');
				const bad: [string, unknown][] = [
					['a repeat', [own, own]],
					['out of range', [funding.unsigned.outs.length]],
					['negative', [-1]],
					['the funding index', [fundingIndex]],
					['not an array', String(own)],
					['a non-integer', [own + 0.5]],
					['a string entry', [String(own)]]
				];
				for (const [what, value] of bad)
					expect(
						reads(
							withFunding(r.base, (f): void => {
								f.localOutputs = value;
							})
						),
						what
					).to.equal(INVALID);
				expect(
					reads(
						withFunding(r.base, (f): void => {
							delete f.localOutputs;
						})
					),
					'absent: a release written before 6d'
				).to.equal('ok');
				expect(
					reads(
						withFunding(r.base, (f): void => {
							f.localOutputs = [];
						})
					),
					'empty'
				).to.equal('ok');
			});

			it("W1. the parser takes one conversion-bumped after the release (the giver's after its funded row) with exactly its keys, a canonical fee and a rate from 1 to 250,000, spending this side's outputs and no other output or input of the candidate; it refuses every other placement and shape, and a second row (section 3, M3)", async () => {
				const x = await bumpPair(s, kind, {}, { prepare: twoCoins });
				for (const i of [x.G, x.K]) {
					const mine = candidateOutput(x, i, ownOutput(x, i));
					const tx = childTx([mine]);
					const r = sideRows(x, i, tx);
					const side = i === x.G ? 'giver: ' : 'taker: ';
					expect(reads([...r.base, r.bumped()]), side + 'the row').to.equal(
						'ok'
					);
					const state = checkedFinalConversions([...r.base, r.bumped()]).find(
						(c): boolean => c.digest === digestOf(x, i)
					) as unknown as { bumped?: unknown };
					expect(state.bumped, side + "the state's bumped").to.deep.equal({
						transaction: tx.toHex(),
						fee: FEE,
						feeratePerKw: RATE
					});
					const good: [string, Row][] = [
						['a fee of 0', r.bumped({ fee: '0' })],
						['a rate of 1', r.bumped({ feeratePerKw: 1 })],
						['a rate of 250,000', r.bumped({ feeratePerKw: 250_000 })]
					];
					for (const [what, row] of good)
						expect(reads([...r.base, row]), side + what).to.equal('ok');
					expect(
						reads([...r.base, r.peer, r.bumped()]),
						side + 'after a peer row alone'
					).to.equal('ok');
					const peerOut = candidateOutput(x, i, ownOutput(x, (1 - i) as 0 | 1));
					const fundingOut = candidateOutput(x, i, x.candIndex);
					const f = factsOf(x, i);
					const shared = f.sharedIndex;
					const candidateInput: IStubCancelInput = {
						txid: Buffer.from(f.unsigned.ins[shared].hash)
							.reverse()
							.toString('hex'),
						vout: f.unsigned.ins[shared].index,
						script: Buffer.from(f.scripts[shared], 'hex'),
						value: BigInt(f.values[shared])
					};
					const coin = coinInput(hostCoin('6d w1 ' + kind + ' ' + i, 20_000n));
					const preRelease = r.release.slice(0, -1);
					expect(reads(preRelease), 'fixture: before the release').to.equal(
						'ok'
					);
					const bad: [string, Row[]][] = [
						['before the release', [...preRelease, r.bumped()]],
						[
							'a release without localOutputs',
							withFunding([...r.base], (fd): void => {
								delete fd.localOutputs;
							}).concat([r.bumped()])
						],
						['an identical second', [...r.base, r.bumped(), r.bumped()]],
						[
							'a different second',
							[
								...r.base,
								r.bumped(),
								r.bumped({ transaction: childTx([mine], 1).toHex() })
							]
						],
						['an extra key', [...r.base, { ...r.bumped(), extra: 1 }]],
						...(['transaction', 'fee', 'feeratePerKw'] as const).map(
							(k): [string, Row[]] => [
								'no ' + k,
								[
									...r.base,
									Object.fromEntries(
										Object.entries(r.bumped()).filter(
											([key]): boolean => key !== k
										)
									)
								]
							]
						),
						[
							'a fee with a leading zero',
							[...r.base, r.bumped({ fee: '04660' })]
						],
						['a negative fee', [...r.base, r.bumped({ fee: '-4660' })]],
						['a fee as a number', [...r.base, r.bumped({ fee: 4660 })]],
						['a rate of 0', [...r.base, r.bumped({ feeratePerKw: 0 })]],
						[
							'a rate of 250,001',
							[...r.base, r.bumped({ feeratePerKw: 250_001 })]
						],
						['a rate of 1.5', [...r.base, r.bumped({ feeratePerKw: 1.5 })]],
						[
							'a rate as a string',
							[...r.base, r.bumped({ feeratePerKw: '5000' })]
						],
						[
							'a transaction that does not decode',
							[...r.base, r.bumped({ transaction: 'ab'.repeat(20) })]
						],
						[
							'an unknown digest',
							[...r.base, r.bumped({ digest: 'cd'.repeat(32) })]
						],
						[
							'an outpoint twice',
							[
								...r.base,
								r.bumped({ transaction: childTx([mine, mine]).toHex() })
							]
						],
						[
							'an input of the candidate',
							[
								...r.base,
								r.bumped({
									transaction: childTx([mine, candidateInput]).toHex()
								})
							]
						],
						[
							'no candidate output',
							[...r.base, r.bumped({ transaction: childTx([coin]).toHex() })]
						],
						[
							"the peer's output",
							[...r.base, r.bumped({ transaction: childTx([peerOut]).toHex() })]
						],
						[
							'its own and the funding output',
							[
								...r.base,
								r.bumped({ transaction: childTx([mine, fundingOut]).toHex() })
							]
						],
						[
							"its own and the peer's output",
							[
								...r.base,
								r.bumped({ transaction: childTx([mine, peerOut]).toHex() })
							]
						]
					];
					if (i === x.G)
						bad.push([
							'at the giver before its funded row',
							[...r.release, r.bumped()]
						]);
					else
						expect(
							reads([...r.release, r.bumped()]),
							'the taker needs no funded row'
						).to.equal('ok');
					const bars: [string, Row[]][] = [
						['the revert', [r.reverted]],
						['the confirmation', [r.local, r.peer, r.confirmed]],
						['the parent close', [r.parentClosed]],
						['our local', [r.local]],
						['a reconcile', [r.reconcile]],
						['a stuck row', [r.reconcile, r.stuck]],
						['the verdict', [r.conflict]],
						...(i === x.G
							? ([['our cancel', [r.cancelled]]] as [string, Row[]][])
							: [])
					];
					for (const [what, rows] of bars) {
						expect(
							reads([...r.base, ...rows]),
							side + 'fixture: ' + what + ' reads'
						).to.equal('ok');
						bad.push(['after ' + what, [...r.base, ...rows, r.bumped()]]);
					}
					for (const [what, rows] of bad)
						expect(reads(rows), side + what).to.equal(INVALID);
				}
			});
		});

	describe('plain parent (to-asset)', () => {
		it('W2. every row that may follow the release may follow the bump: the lock rows, the verdict, our cancel, the confirmation and a reconcile, the revert with its told and its residual, the parent close with its told, unanswered, and a stuck row after a lone reconcile (section 3: no new rule on any other row)', async () => {
			const x = await bumpPair(s, 'plain');
			const mine = candidateOutput(x, x.G, SHAPES.plain.one.giver[0]);
			const r = sideRows(x, x.G, childTx([mine]));
			const good: [string, Row[]][] = [
				['peer', [r.peer]],
				['local', [r.local]],
				['the verdict', [r.conflict]],
				['our cancel', [r.cancelled]],
				['unanswered', [r.unanswered]],
				['the confirmation', [r.local, r.peer, r.confirmed]],
				['a reconcile', [r.local, r.peer, r.confirmed, r.reconcile]],
				['the revert', [r.reverted]],
				['the revert told', [r.reverted, r.revertTold]],
				['the residual', [r.reverted, r.revertedConfirmed]],
				['the parent close', [r.parentClosed]],
				['the parent close told', [r.parentClosed, r.revertTold]],
				['a stuck row', [r.reconcile, r.stuck]]
			];
			for (const [what, rows] of good) {
				expect(
					reads([...r.base, ...rows]),
					'fixture: ' + what + ' reads without the bump'
				).to.equal('ok');
				expect(reads([...r.base, r.bumped(), ...rows]), what).to.equal('ok');
			}
		});

		it("W3. the writer: the row, an identical repeat answers false, another refused; the readers answer it (the rebroadcast state's child too), tolerantly; a reverted digest, a parent-closed one, one after our local and an unfunded giver are refused by their texts, with nothing written (section 3)", async () => {
			const x = await bumpPair(s, 'plain');
			const mine = candidateOutput(x, x.G, SHAPES.plain.one.giver[0]);
			const tx = childTx([mine]);
			const row = { transaction: tx.toHex(), fee: FEE, feeratePerKw: RATE };
			expect(readBump(x, x.G), 'no row yet').to.equal(undefined);
			expect(writeBump(x, x.G, row), 'the row').to.equal('ok: true');
			expect(writeBump(x, x.G, row), 'an identical repeat').to.equal(
				'ok: false'
			);
			expect(
				writeBump(x, x.G, { ...row, transaction: childTx([mine], 1).toHex() }),
				'another child'
			).to.equal(INVALID);
			expect(
				writeBump(x, x.G, { ...row, feeratePerKw: RATE + 1 }),
				'another rate'
			).to.equal(INVALID);
			expect(bumpRows(x, x.G), 'one row').to.deep.equal([
				{ kind: 'conversion-bumped', digest: digestOf(x, x.G), ...row }
			]);
			expect(readBump(x, x.G), 'the reader').to.deep.equal(row);
			expect(
				rebroadcastChildOf(x, x.G),
				"the rebroadcast state's child"
			).to.equal(tx.toHex());
			plant(x.p.stores[x.G], x.p.id, {
				kind: 'conversion-other',
				digest: digestOf(x, x.G)
			});
			expect(readBump(x, x.G), 'unreadable: none').to.equal(undefined);

			const y = await bumpPair(s, 'plain');
			const yRow = {
				transaction: childTx([candidateOutput(y, y.G, 1)]).toHex(),
				fee: FEE,
				feeratePerKw: RATE
			};
			expect(await revertSide(y, y.G), 'the giver reverts').to.equal('ok');
			expect(writeBump(y, y.G, yRow), 'a reverted digest').to.equal(
				'throws: ' + BUMP_BASE_TEXTS.exitsReverted
			);
			const z = await bumpPair(s, 'plain');
			const zRow = {
				transaction: childTx([candidateOutput(z, z.G, 1)]).toHex(),
				fee: FEE,
				feeratePerKw: RATE
			};
			expect(
				writeParentClosed(z, z.G, {
					txid: 'c2'.repeat(32),
					height: PAIR_HEIGHT + 20
				}),
				'fixture: the parent-close row'
			).to.equal('ok: true');
			expect(writeBump(z, z.G, zRow), 'a parent-closed digest').to.equal(
				'throws: ' + BUMP_BASE_TEXTS.parentEnded
			);
			const w = await bumpPair(s, 'plain');
			writeLocalLockRow(w, w.G);
			expect(
				writeBump(w, w.G, {
					transaction: childTx([candidateOutput(w, w.G, 1)]).toHex(),
					fee: FEE,
					feeratePerKw: RATE
				}),
				'after our local'
			).to.equal(INVALID);
			const v = await bumpPair(s, 'plain', {}, { shape: 'taker-held' });
			expect(
				writeBump(v, v.G, {
					transaction: childTx([candidateOutput(v, v.G, 1)]).toHex(),
					fee: FEE,
					feeratePerKw: RATE
				}),
				'an unfunded giver'
			).to.equal(INVALID);
			for (const [what, q] of [
				['reverted', y],
				['parent-closed', z],
				['after our local', w],
				['unfunded', v]
			] as const)
				expect(bumpRows(q, q.G), what + ': nothing written').to.deep.equal([]);
		});
	});
});
