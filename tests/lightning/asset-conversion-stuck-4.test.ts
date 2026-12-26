/**
 * #2151 Step 6c2, contract section 8 PC1, PC1b, PC2 and S4: the two new
 * rows of the `conversion` scope, `conversion-parent-closed` (section 2.1
 * as amended by v1.1 item 10) and `conversion-stuck` (section 3.2 as
 * amended by v1.1 item 3), on lists built from each side's own scope as
 * 6c1's W cases do, and their writers (sections 2.2 and 3.2), each refusal
 * by its text. PC1b also covers section 2.2's table of writers that refuse
 * a parent-closed digest (v1.1 item 7). S4b, S4c and S4d are the code
 * worker's survivor pins. Each case runs on both pairs: the plain parent
 * (a conversion to an asset) and the asset parent (to bitcoin).
 */
import { expect } from 'chai';
import sinon from 'sinon';
import * as bitcoin from 'bitcoinjs-lib';
import { checkedFinalConversions } from '../../src/lightning/storage/final-conversion-exits';
import { finalBranchReaders } from '../../src/lightning/storage/final-branch-readers';
import { scratch } from './helpers/channel-type-pairs';
import {
	PAIR_HEIGHT,
	stubCancelTransaction,
	type IStubCancelInput
} from './helpers/conversion-managers';
import { eventOf } from './helpers/conversion-funding';
import { conversionEvents } from './helpers/conversion-signing';
import {
	adoptBoth,
	DIRECTION,
	lockRun,
	PAIRS
} from './helpers/conversion-lock';
import {
	digestOf,
	lastAttemptRow,
	revertSide,
	scopeKinds,
	scopeReads
} from './helpers/conversion-revert';
import { exitOn, type IExitPair } from './helpers/conversion-two-exits';
import { factsOf } from './helpers/conversion-conflict';
import { cancelPair } from './helpers/conversion-cancel';
import {
	closeParentClosedAttempt,
	digestAt,
	parentClosedRows,
	stuckConflict,
	stuckRows,
	stuckRun,
	STUCK_BASE_TEXTS,
	STUCK_TEXTS,
	writeParentClosed,
	writeStuck
} from './helpers/conversion-stuck';

type Row = Record<string, unknown>;
const INVALID = 'throws: ' + STUCK_BASE_TEXTS.invalidExits;
const BLOCK = 'ab'.repeat(32);
const H = PAIR_HEIGHT + 20;

/** The strict reader over `events`: 'ok' or 'throws: <message>'. */
function reads(events: readonly unknown[]): string {
	try {
		checkedFinalConversions(events);
		return 'ok';
	} catch (e) {
		return 'throws: ' + (e instanceof Error ? e.message : String(e));
	}
}

/** Side i's rows through its release, and each row a case adds after it. */
interface ISideRows {
	base: Row[];
	funded?: Row;
	parentClosed(fields?: Row): Row;
	stuck(fields?: Row): Row;
	reverted: Row;
	revertedConfirmed: Row;
	revertTold: Row;
	conflict: Row;
	cancelled: Row;
	unanswered: Row;
	local: Row;
	peer: Row;
	reconcile: Row;
	confirmed: Row;
}

function sideRows(x: IExitPair, i: 0 | 1, close: string): ISideRows {
	const all = conversionEvents(x.p.stores[i], x.p.id).map(
		(e): Row => ({ ...(e as unknown as Row) })
	);
	const released = all.findIndex(
		(e): boolean => e.kind === 'conversion-released'
	);
	expect(released, 'side ' + i + ' has its release').to.be.at.least(0);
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
	const conflict = {
		digest,
		conflictTxid: 'cd'.repeat(32),
		inputIndex: index,
		height: PAIR_HEIGHT + 3
	};
	const inputs = f.localInputs.map(
		(n): IStubCancelInput => ({
			txid: Buffer.from(f.unsigned.ins[n].hash).reverse().toString('hex'),
			vout: f.unsigned.ins[n].index,
			script: Buffer.from(f.scripts[n], 'hex'),
			value: BigInt(f.values[n])
		})
	);
	const cancel = inputs.length
		? stubCancelTransaction(inputs, {
				candidateFeeSats: 1800n,
				feeratePerKw: 1000,
				fee: (t): bigint => BigInt(1800 + t.virtualSize())
		  }).transaction
		: undefined;
	return {
		base: all.slice(0, released + 1),
		funded: all.find((e): boolean => e.kind === 'conversion-funded'),
		parentClosed: (fields: Row = {}): Row => ({
			kind: 'conversion-parent-closed',
			digest,
			closeTxid: close,
			height: H,
			...fields
		}),
		stuck: (fields: Row = {}): Row => ({
			kind: 'conversion-stuck',
			...conflict,
			...fields
		}),
		reverted: { kind: 'conversion-reverted', ...conflict },
		revertedConfirmed: {
			kind: 'conversion-reverted-confirmed',
			digest,
			txid: x.cand,
			height: H
		},
		revertTold: { kind: 'conversion-revert-told', digest },
		conflict: { kind: 'conversion-conflict', ...conflict },
		cancelled: {
			kind: 'conversion-cancelled',
			digest,
			transaction: cancel?.toHex() ?? '',
			cause: 'operator',
			fee: '1911'
		},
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
		}
	};
}

/** Append one lock event of side i through its branch readers' writer, as the lock does. */
function writeLock(x: IExitPair, i: 0 | 1, row: Row): void {
	const readers = finalBranchReaders(x.p.stores[i]) as unknown as {
		recordFinalConversionLock(
			id: string,
			digest: string,
			event: unknown,
			blockHeight?: number
		): void;
	};
	readers.recordFinalConversionLock(
		x.p.id,
		String(row.digest),
		row.event,
		row.blockHeight as number | undefined
	);
}

const without = (row: Row, key: string): Row => {
	const out = { ...row };
	delete out[key];
	return out;
};

describe('Asset conversion stuck 4 (#2151 Step 6c2, PC1, PC1b, PC2 and S4: the rows and their writers)', function () {
	this.timeout(150000);
	const s = scratch('conversion-stuck-4-');
	after(() => s.release());
	afterEach(() => sinon.restore());

	for (const kind of PAIRS)
		describe(`${kind} parent (${DIRECTION[kind]})`, () => {
			it('PC1. the parser takes one conversion-parent-closed after the release, with exactly its keys, after the rows that may come before it, a reconcile among them, with conversion-revert-told once after it, and its state; it refuses every placement, key, txid and height the contract refuses, and every row after it (section 2.1, v1.1 item 10, #2278)', async () => {
				const x = await cancelPair(s, kind);
				const G = x.G;
				const close = bitcoin.Transaction.fromBuffer(
					exitOn(x, x.K, x.parent)
				).getId();
				const r = sideRows(x, G, close);
				const pc = r.parentClosed();
				const funded = r.funded ? [r.funded] : [];
				expect(reads([...r.base, pc]), 'the row').to.equal('ok');
				const state = checkedFinalConversions([...r.base, pc]).find(
					(c): boolean => c.digest === digestOf(x, G)
				) as unknown as { parentClosed?: unknown };
				expect(state.parentClosed, "the state's parentClosed").to.deep.equal({
					closeTxid: close,
					height: H
				});
				const before: [string, Row[]][] = [
					['peer', [r.peer]],
					['local', [r.local]],
					['local and peer', [r.local, r.peer]],
					['conversion-conflict', [r.conflict]],
					['conversion-cancelled', [r.cancelled]],
					['a reconcile (#2278)', [r.local, r.peer, r.reconcile]],
					[
						'the confirmation and a reconcile (#2278)',
						[r.local, r.peer, r.confirmed, r.reconcile]
					],
					['conversion-funded', funded],
					['conversion-unanswered', [...funded, r.unanswered]]
				];
				for (const [what, rows] of before)
					expect(reads([...r.base, ...rows, pc]), 'after ' + what).to.equal(
						'ok'
					);
				expect(
					reads([...r.base, pc, r.revertTold]),
					'conversion-revert-told after it'
				).to.equal('ok');
				const bad: [string, Row[]][] = [
					['an extra key', [...r.base, { ...pc, extra: 1 }]],
					['no closeTxid', [...r.base, without(pc, 'closeTxid')]],
					['no height', [...r.base, without(pc, 'height')]],
					[
						'before the release',
						[
							...r.base.filter(
								(e): boolean => e.kind !== 'conversion-released'
							),
							pc
						]
					],
					['after a revert', [...r.base, r.reverted, pc]],
					[
						'after the confirmation',
						[...r.base, r.local, r.peer, r.confirmed, pc]
					],
					[
						'after a stuck row',
						[...r.base, r.local, r.peer, r.reconcile, r.stuck(), pc]
					],
					['a second, identical', [...r.base, pc, pc]],
					[
						'a second, another close',
						[...r.base, pc, r.parentClosed({ closeTxid: 'ef'.repeat(32) })]
					],
					[
						"closeTxid the candidate's",
						[...r.base, r.parentClosed({ closeTxid: x.cand })]
					],
					[
						"closeTxid the parent's",
						[...r.base, r.parentClosed({ closeTxid: x.parent })]
					],
					[
						'closeTxid not 32 bytes',
						[...r.base, r.parentClosed({ closeTxid: 'cd'.repeat(31) })]
					],
					[
						'closeTxid in capitals',
						[...r.base, r.parentClosed({ closeTxid: 'CD'.repeat(32) })]
					],
					['height 0', [...r.base, r.parentClosed({ height: 0 })]],
					['height -1', [...r.base, r.parentClosed({ height: -1 })]],
					['height 1.5', [...r.base, r.parentClosed({ height: 1.5 })]],
					[
						'height as text',
						[...r.base, r.parentClosed({ height: String(H) })]
					],
					[
						'an unknown digest',
						[...r.base, r.parentClosed({ digest: 'ee'.repeat(32) })]
					],
					['local after it', [...r.base, pc, r.local]],
					['peer after it', [...r.base, pc, r.peer]],
					['reconcile after it', [...r.base, r.local, r.peer, pc, r.reconcile]],
					['confirmed after it', [...r.base, r.local, r.peer, pc, r.confirmed]],
					['funded after it', [...r.base, pc, ...(r.funded ? [r.funded] : [])]],
					['unanswered after it', [...r.base, pc, r.unanswered]],
					['conflict after it', [...r.base, pc, r.conflict]],
					['cancelled after it', [...r.base, pc, r.cancelled]],
					['reverted after it', [...r.base, pc, r.reverted]],
					['reverted-confirmed after it', [...r.base, pc, r.revertedConfirmed]],
					['stuck after it', [...r.base, pc, r.stuck()]],
					[
						'stuck after it, reconciled (#2278)',
						[...r.base, r.local, r.peer, r.reconcile, pc, r.stuck()]
					],
					['revert-told twice', [...r.base, pc, r.revertTold, r.revertTold]],
					['revert-told with no end', [...r.base, r.revertTold]]
				];
				if (!r.funded)
					bad.splice(
						bad.findIndex((b): boolean => b[0] === 'funded after it'),
						1
					);
				for (const [what, rows] of bad)
					expect(reads(rows), what).to.equal(INVALID);
			});

			it('PC1b. after the row every writer of a row the parser refuses refuses the digest with "Conversion exits ended by a close of their parent", the record writer and its input included, nothing is written and the scope still reads (section 2.2, v1.1 item 7)', async () => {
				const x = await cancelPair(s, kind, {}, { shape: 'taker-held' });
				const { p, G, K } = x;
				const store = p.stores[G];
				const digest = digestOf(x, G);
				const readers = finalBranchReaders(store) as unknown as {
					recordFinalConversionLock(
						id: string,
						digest: string,
						event: unknown
					): void;
					recordFinalConversionConfirmed(
						id: string,
						digest: string,
						txid: string,
						blockHash: string
					): boolean;
					conversionTypeInput(id: string, digest: string): unknown;
					checkFinalChannelType(
						id: string,
						input: unknown,
						root: unknown
					): void;
					revertFinalConversion(
						id: string,
						digest: string,
						conflict: unknown
					): void;
					recordConversionConflict(
						id: string,
						digest: string,
						conflict: unknown
					): boolean;
					recordConversionCancelled(
						id: string,
						digest: string,
						cancel: unknown
					): boolean;
					recordConversionRevertedConfirmed(
						id: string,
						digest: string,
						txid: string,
						height: number
					): boolean;
				};
				const signed = p.stores[K].releasedFinalConversions(p.id)[0].funding
					.transaction!;
				const reserved = eventOf(
					store,
					p.id,
					'funding-reserved'
				) as unknown as {
					localOutpoints: string[];
				};
				const released = eventOf(
					store,
					p.id,
					'conversion-released'
				) as unknown as {
					funding: Parameters<typeof store.releaseFinalConversionExits>[2];
				};
				const exits = eventOf(
					store,
					p.id,
					'conversion-exits'
				) as unknown as Row;
				const { kind: _kind, ...retained } = exits;
				const terms = {
					channelId: p.id,
					txid: x.cand,
					outputIndex: x.candIndex,
					finalDigest: digest,
					minimumDepth: (exits.candidate as { minimumDepth: number })
						.minimumDepth
				};
				const input = readers.conversionTypeInput(p.id, digest);
				const close = bitcoin.Transaction.fromBuffer(
					exitOn(x, K, x.parent)
				).getId();
				expect(
					writeParentClosed(x, G, { txid: close, height: H }),
					'the row'
				).to.equal('ok: true');
				const kinds = scopeKinds(x, G);
				const r = sideRows(x, G, close);
				const outcome = (run: () => unknown): string => {
					try {
						run();
						return 'ok';
					} catch (e) {
						return 'throws: ' + (e instanceof Error ? e.message : String(e));
					}
				};
				const conflict = {
					txid: 'cd'.repeat(32),
					inputIndex: factsOf(x, G).localInputs[0],
					height: PAIR_HEIGHT + 3
				};
				const refusals = {
					funded: outcome((): unknown =>
						store.recordFinalConversionFunded(p.id, digest, signed)
					),
					unanswered: outcome((): unknown =>
						store.recordFinalConversionUnanswered(p.id, digest)
					),
					reserve: outcome((): unknown =>
						store.reserveFinalConversionFunding(
							p.id,
							digest,
							reserved.localOutpoints
						)
					),
					release: outcome((): unknown =>
						store.releaseFinalConversionExits(p.id, digest, released.funding)
					),
					lock: outcome((): unknown =>
						readers.recordFinalConversionLock(p.id, digest, {
							kind: 'peer',
							terms
						})
					),
					confirmed: outcome((): unknown =>
						readers.recordFinalConversionConfirmed(p.id, digest, x.cand, BLOCK)
					),
					retain: outcome((): unknown =>
						store.retainFinalConversionExits(
							p.id,
							retained as never,
							p.roots[G]
						)
					),
					revert: outcome((): unknown =>
						readers.revertFinalConversion(p.id, digest, conflict)
					),
					conflict: outcome((): unknown =>
						readers.recordConversionConflict(p.id, digest, conflict)
					),
					cancelled: outcome((): unknown =>
						readers.recordConversionCancelled(p.id, digest, {
							transaction: r.cancelled.transaction,
							cause: 'operator',
							fee: '1911'
						})
					),
					revertedConfirmed: outcome((): unknown =>
						readers.recordConversionRevertedConfirmed(p.id, digest, x.cand, H)
					),
					typeInput: outcome((): unknown =>
						readers.conversionTypeInput(p.id, digest)
					),
					record: outcome((): unknown =>
						readers.checkFinalChannelType(p.id, input, p.roots[G])
					)
				};
				const ended = 'throws: ' + STUCK_TEXTS.ended;
				expect(
					refusals,
					'each writer at the parent-closed giver'
				).to.deep.equal({
					funded: ended,
					unanswered: ended,
					reserve: ended,
					release: ended,
					lock: ended,
					confirmed: ended,
					retain: ended,
					revert: ended,
					conflict: ended,
					cancelled: ended,
					revertedConfirmed: ended,
					typeInput: ended,
					record: ended
				});
				expect(scopeKinds(x, G), 'nothing written').to.deep.equal(kinds);
				expect(scopeReads(x, G), 'the scope reads').to.equal('ok');
			});

			it("PC2. the parent-close writer refuses a reverted digest, an adopted one with no reconcile and an unreleased one, each by its text; an identical repeat answers false and another close is invalid; the attempt record's twin refuses a record that is not the parent-closed one by its text, and closes it with its reason after the row (section 2.2)", async () => {
				const x = await cancelPair(s, kind, {}, { shape: 'unreleased' });
				const close = { txid: 'cd'.repeat(32), height: H };
				expect(
					writeParentClosed(x, x.K, close, digestAt(x, x.K)),
					'an unreleased digest'
				).to.equal(INVALID);
				expect(await revertSide(x, x.G), 'fixture: the giver reverts').to.equal(
					'ok'
				);
				expect(writeParentClosed(x, x.G, close), 'a reverted digest').to.equal(
					'throws: ' + STUCK_BASE_TEXTS.reverted
				);
				const y = await cancelPair(s, kind);
				const open = lastAttemptRow(y, y.G).count;
				expect(
					closeParentClosedAttempt(y, y.G, open),
					"the attempt record's twin before the row"
				).to.equal('throws: ' + STUCK_TEXTS.notParentClosed);
				expect(writeParentClosed(y, y.G, close), 'the row').to.equal(
					'ok: true'
				);
				expect(
					closeParentClosedAttempt(y, y.G, open + 1),
					'another sequence'
				).to.equal('throws: ' + STUCK_TEXTS.notParentClosed);
				expect(
					closeParentClosedAttempt(y, y.G, open),
					"the attempt record's twin after the row"
				).to.equal('ok: undefined');
				expect(
					lastAttemptRow(y, y.G),
					'closed with its reason'
				).to.deep.include({
					kind: 'conversion-withdrawn',
					reason: STUCK_TEXTS.reason
				});
				expect(
					writeParentClosed(y, y.G, close),
					'an identical repeat'
				).to.equal('ok: false');
				expect(
					writeParentClosed(y, y.G, { ...close, height: H + 1 }),
					'another close'
				).to.equal(INVALID);
				expect(parentClosedRows(y, y.G), 'one row').to.deep.equal([
					{
						kind: 'conversion-parent-closed',
						digest: digestOf(y, y.G),
						closeTxid: close.txid,
						height: H
					}
				]);
				const a = await lockRun(s, kind);
				await adoptBoth(a);
				expect(writeParentClosed(a, a.G, close), 'an adopted digest').to.equal(
					'throws: ' + STUCK_TEXTS.parentAdopted
				);
			});

			it('S4. the parser takes one conversion-stuck after a reconcile, with or without conversion-confirmed, and conversion-revert-told once after it; it refuses every other placement, key, txid, input and height, and every row after it; the writer refuses a digest that is not adopted and reconciled by its text, and answers false for a repeat (section 3.2, v1.1 item 3)', async () => {
				const r = await stuckRun(s, kind);
				const G = r.G;
				const rows = sideRows(r, G, 'cd'.repeat(32));
				const conflictRow = rows.stuck();
				const reconcileRows = conversionEvents(r.p.stores[G], r.p.id)
					.map((e): Row => ({ ...(e as unknown as Row) }))
					.slice(rows.base.length);
				// The scope as written, through the reconcile, confirmation included.
				const scope = [...rows.base, ...reconcileRows];
				expect(
					scope.some((e): boolean => e.kind === 'conversion-confirmed'),
					'fixture: confirmed'
				).to.equal(true);
				expect(reads([...scope, conflictRow]), 'the row').to.equal('ok');
				expect(
					reads([
						...rows.base,
						rows.local,
						rows.peer,
						rows.reconcile,
						conflictRow
					]),
					'after a reconcile with no confirmation'
				).to.equal('ok');
				expect(
					reads([...scope, conflictRow, rows.revertTold]),
					'conversion-revert-told after it'
				).to.equal('ok');
				const state = checkedFinalConversions([...scope, conflictRow]).find(
					(c): boolean => c.digest === digestOf(r, G)
				) as unknown as { stuck?: unknown };
				expect(state.stuck, "the state's stuck").to.deep.equal({
					conflictTxid: 'cd'.repeat(32),
					inputIndex: conflictRow.inputIndex,
					height: PAIR_HEIGHT + 3
				});
				const f = factsOf(r, G);
				const bad: [string, Row[]][] = [
					[
						'no reconcile',
						[...rows.base, rows.local, rows.peer, rows.confirmed, conflictRow]
					],
					['right after the release', [...rows.base, conflictRow]],
					['an extra key', [...scope, { ...conflictRow, extra: 1 }]],
					['no inputIndex', [...scope, without(conflictRow, 'inputIndex')]],
					[
						"conflictTxid the candidate's",
						[...scope, rows.stuck({ conflictTxid: r.cand })]
					],
					[
						'conflictTxid not 32 bytes',
						[...scope, rows.stuck({ conflictTxid: 'cd'.repeat(31) })]
					],
					[
						'the shared input',
						[...scope, rows.stuck({ inputIndex: f.sharedIndex })]
					],
					[
						'no input of the release',
						[...scope, rows.stuck({ inputIndex: 99 })]
					],
					['height 0', [...scope, rows.stuck({ height: 0 })]],
					['a second', [...scope, conflictRow, conflictRow]],
					['conflict after it', [...scope, conflictRow, rows.conflict]],
					[
						'conflict after it, no confirmation',
						[
							...rows.base,
							rows.local,
							rows.peer,
							rows.reconcile,
							conflictRow,
							rows.conflict
						]
					],
					['unanswered after it', [...scope, conflictRow, rows.unanswered]],
					[
						'parent-closed after it',
						[...scope, conflictRow, rows.parentClosed()]
					],
					[
						'revert-told twice',
						[...scope, conflictRow, rows.revertTold, rows.revertTold]
					]
				];
				for (const [what, list] of bad)
					expect(reads(list), what).to.equal(INVALID);
				// The writer.
				const conflict = stuckConflict(r);
				const c = {
					txid: conflict.tx.getId(),
					inputIndex: conflict.index,
					height: conflict.height
				};
				expect(writeStuck(r, G, c), 'the row').to.equal('ok: true');
				expect(writeStuck(r, G, c), 'a repeat').to.equal('ok: false');
				expect(stuckRows(r, G), 'one row').to.have.length(1);
				const y = await cancelPair(s, kind);
				expect(writeStuck(y, y.G, c), 'released, not adopted').to.equal(
					'throws: ' + STUCK_TEXTS.notStuck
				);
				const a = await lockRun(s, kind);
				await adoptBoth(a);
				expect(writeStuck(a, a.G, c), 'adopted, not reconciled').to.equal(
					'throws: ' + STUCK_TEXTS.notStuck
				);
			});

			it('S4b. the stuck writer refuses a released digest with a reconcile on disk that no record adopts, by its text, and writes nothing (section 3.2; the survivor pin of w-stuck-adopted)', async () => {
				const y = await cancelPair(s, kind);
				const rows = sideRows(y, y.G, 'cd'.repeat(32));
				for (const row of [rows.local, rows.peer, rows.reconcile])
					writeLock(y, y.G, row);
				expect(
					scopeKinds(y, y.G).filter((k): boolean => k === 'conversion-lock'),
					'fixture: local, peer and reconcile on disk'
				).to.have.length(3);
				const conflict = stuckConflict(y);
				expect(
					writeStuck(y, y.G, {
						txid: conflict.tx.getId(),
						inputIndex: conflict.index,
						height: conflict.height
					}),
					'reconciled, not adopted'
				).to.equal('throws: ' + STUCK_TEXTS.notStuck);
				expect(stuckRows(y, y.G), 'nothing written').to.deep.equal([]);
			});

			it("S4c. after the stuck row the giver's unanswered writer, which appends unchecked, refuses with the parser's text, and the scope still reads (section 3.2, the code worker's deviation 2; the survivor pin of w-funded-stuck)", async () => {
				const r = await stuckRun(s, kind);
				const G = r.G;
				const conflict = stuckConflict(r);
				expect(
					writeStuck(r, G, {
						txid: conflict.tx.getId(),
						inputIndex: conflict.index,
						height: conflict.height
					}),
					'fixture: the stuck row'
				).to.equal('ok: true');
				let answer: string;
				try {
					answer =
						'ok: ' +
						String(
							r.p.stores[G].recordFinalConversionUnanswered(
								r.p.id,
								digestOf(r, G)
							)
						);
				} catch (e) {
					answer = 'throws: ' + (e instanceof Error ? e.message : String(e));
				}
				expect(answer, 'unanswered after the stuck row').to.equal(INVALID);
				expect(scopeReads(r, G), 'the scope still reads').to.equal('ok');
				expect(
					scopeKinds(r, G).filter(
						(k): boolean => k === 'conversion-unanswered'
					),
					'nothing written'
				).to.deep.equal([]);
			});

			it("S4d. the stuck row's input rule refuses the shared input even when a release's peerInputs names it: a built release lists its own shared index, and a stuck row naming it is invalid while one naming a wallet input reads (section 3.2; the survivor pin of s-p-shared)", async () => {
				const r = await stuckRun(s, kind);
				const G = r.G;
				const rows = sideRows(r, G, 'cd'.repeat(32));
				const f = factsOf(r, G);
				const base = rows.base.map((row): Row => {
					if (row.kind !== 'conversion-released') return row;
					const funding = row.funding as { peerInputs: number[] };
					return {
						...row,
						funding: {
							...funding,
							peerInputs: [...funding.peerInputs, f.sharedIndex]
						}
					};
				});
				const scope = [...base, rows.local, rows.peer, rows.reconcile];
				expect(
					reads([...scope, rows.stuck()]),
					'control: a wallet input'
				).to.equal('ok');
				expect(
					reads([...scope, rows.stuck({ inputIndex: f.sharedIndex })]),
					'the shared input, though listed'
				).to.equal(INVALID);
			});
		});
});
