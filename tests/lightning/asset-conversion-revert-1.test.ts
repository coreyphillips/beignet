/**
 * #2151 Step 6a, contract section 9 V1 as amended by v1.1 items 2, 6 and
 * 7: the `conversion-reverted` row and its parser, and the revert through
 * the hook. Each case runs on both pairs: the plain parent (a conversion
 * to an asset) and the asset parent (to bitcoin).
 *
 * The parser cases read event lists built from a released pair's own rows
 * with `checkedFinalConversions`, the store's strict reader; each pairs a
 * refusal with the list it extends, so on the base, where the kind is
 * unknown, the case fails at the list that must read. The hook's and the
 * SS writer's refusals are in asset-conversion-revert-2.test.ts.
 */
import { expect } from 'chai';
import sinon from 'sinon';
import { checkedFinalConversions } from '../../src/lightning/storage/final-conversion-exits';
import { scratch } from './helpers/channel-type-pairs';
import { PAIR_HEIGHT } from './helpers/conversion-managers';
import { conversionEvents } from './helpers/conversion-signing';
import { releasedPair, type IExitPair } from './helpers/conversion-two-exits';
import { DIRECTION, PAIRS, quietOf } from './helpers/conversion-lock';
import {
	conflictOf,
	CONFLICT_TXID,
	digestOf,
	expectedRevertRow,
	releaseInputs,
	REVERT_BASE_TEXTS,
	REVERT_TEXTS,
	revertRows,
	revertSide,
	scopeKinds,
	scopeReads,
	writeRevert,
	type IRevertConflict
} from './helpers/conversion-revert';

type Row = Record<string, unknown>;

const INVALID = 'throws: ' + REVERT_BASE_TEXTS.invalidExits;
const BLOCK = 'ab'.repeat(32);
const OTHER_BLOCK = 'cd'.repeat(32);

/** The strict reader over `events`: 'ok' or 'throws: <message>'. */
function reads(events: readonly unknown[]): string {
	try {
		checkedFinalConversions(events);
		return 'ok';
	} catch (e) {
		return 'throws: ' + (e instanceof Error ? e.message : String(e));
	}
}

/** The rows of one side of a released pair, as the parser cases build on them. */
interface ISideRows {
	/** Up to and including `conversion-released`. */
	base: Row[];
	digest: string;
	/** The parent's funding txid. */
	parent: string;
	conflict: IRevertConflict;
	/** The giver's own `conversion-funded`, at the giver only. */
	funded?: Row;
	lock: { peer: Row; local: Row; reconcile: Row; confirmed: Row };
	reverted(conflict?: Partial<IRevertConflict>): Row;
	told: Row;
	residual(fields?: Row): Row;
}

function sideRows(x: IExitPair, i: 0 | 1): ISideRows {
	const all = conversionEvents(x.p.stores[i], x.p.id).map(
		(e): Row => ({ ...(e as unknown as Row) })
	);
	const released = all.findIndex((e) => e.kind === 'conversion-released');
	expect(released, 'side ' + i + ' has its release').to.be.at.least(0);
	const base = all.slice(0, released + 1);
	const digest = digestOf(x, i);
	const conflict = conflictOf(x, i);
	const minimumDepth = (
		all.find((e) => e.kind === 'conversion-exits') as {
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
	const funded = all.find((e) => e.kind === 'conversion-funded');
	return {
		base,
		digest,
		parent: x.parent,
		conflict,
		...(funded && { funded }),
		lock: {
			peer: { kind: 'conversion-lock', digest, event: { kind: 'peer', terms } },
			local: {
				kind: 'conversion-lock',
				digest,
				event: { kind: 'local', blockHash: BLOCK, terms },
				blockHeight: PAIR_HEIGHT + 1
			},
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
		},
		reverted: (c: Partial<IRevertConflict> = {}): Row => {
			const v = { ...conflict, ...c };
			return {
				kind: 'conversion-reverted',
				digest,
				conflictTxid: v.txid,
				inputIndex: v.inputIndex,
				height: v.height
			};
		},
		told: { kind: 'conversion-revert-told', digest },
		residual: (fields: Row = {}): Row => ({
			kind: 'conversion-reverted-confirmed',
			digest,
			txid: x.cand,
			height: PAIR_HEIGHT + 30,
			...fields
		})
	};
}

describe('Asset conversion revert 1 (#2151 Step 6a, V1: the row and its parser)', function () {
	this.timeout(150000);
	const s = scratch('conversion-revert-1-');
	after(() => s.release());
	afterEach(() => sinon.restore());

	for (const kind of PAIRS)
		describe(`${kind} parent (${DIRECTION[kind]})`, () => {
			// One released pair per kind for the parser cases, built by the first
			// case that asks, so a set-up failure fails each case on its own.
			let shared: Promise<IExitPair> | undefined;
			const pair = (): Promise<IExitPair> => (shared ??= releasedPair(s, kind));
			const both = async (): Promise<[ISideRows, ISideRows]> => {
				const x = await pair();
				const rows = [sideRows(x, 0), sideRows(x, 1)];
				return [rows[x.G], rows[x.K]];
			};

			it('P1. the parser reads a conversion-reverted after the release, at the giver and at the taker, and after a peer lock row (section 1, N7)', async () => {
				const [g, k] = await both();
				for (const [who, r] of [
					['giver', g],
					['taker', k]
				] as const) {
					expect(reads(r.base), who + ': the release reads').to.equal('ok');
					expect(
						reads([...r.base, r.reverted()]),
						who + ': the revert after the release reads'
					).to.equal('ok');
					expect(
						reads([...r.base, r.lock.peer]),
						who + ': a peer lock row reads'
					).to.equal('ok');
					expect(
						reads([...r.base, r.lock.peer, r.reverted()]),
						who + ': the revert after a peer lock row reads (N7)'
					).to.equal('ok');
				}
			});

			it('P2. the parser refuses a conversion-reverted after our local lock row, and after conversion-confirmed (Q4)', async () => {
				const [g, k] = await both();
				for (const [who, r] of [
					['giver', g],
					['taker', k]
				] as const) {
					const local = [...r.base, r.lock.local];
					expect(reads(local), who + ': a local reads').to.equal('ok');
					const confirmed = [
						...r.base,
						r.lock.local,
						r.lock.peer,
						r.lock.confirmed
					];
					expect(
						reads(confirmed),
						who + ': local, peer and the confirmation read'
					).to.equal('ok');
					expect(
						reads([...r.base, r.reverted()]),
						who + ': the revert reads'
					).to.equal('ok');
					expect(
						reads([...local, r.reverted()]),
						who + ': the revert after a local'
					).to.equal(INVALID);
					expect(
						reads([...confirmed, r.reverted()]),
						who + ': the revert after the confirmation'
					).to.equal(INVALID);
				}
			});

			it('P3. the parser refuses a conversion-reverted after a reconcile lock row with no local', async () => {
				const [g, k] = await both();
				for (const [who, r] of [
					['giver', g],
					['taker', k]
				] as const) {
					const reconciled = [...r.base, r.lock.peer, r.lock.reconcile];
					expect(reads(reconciled), who + ': peer and reconcile read').to.equal(
						'ok'
					);
					expect(
						reads([...r.base, r.reverted()]),
						who + ': the revert reads'
					).to.equal('ok');
					expect(
						reads([...reconciled, r.reverted()]),
						who + ': the revert after a reconcile'
					).to.equal(INVALID);
				}
			});

			it('P4. the parser refuses a conversion-reverted before its release, and a second one', async () => {
				const [g, k] = await both();
				for (const [who, r] of [
					['giver', g],
					['taker', k]
				] as const) {
					const once = [...r.base, r.reverted()];
					expect(reads(once), who + ': the revert reads').to.equal('ok');
					expect(
						reads([...once, r.reverted()]),
						who + ': a second revert'
					).to.equal(INVALID);
					expect(
						reads([...once, r.reverted({ txid: 'c1'.repeat(32) })]),
						who + ': a second revert on another conflict'
					).to.equal(INVALID);
					const unreleased = r.base.filter(
						(e) => e.kind !== 'conversion-released'
					);
					expect(
						reads([...unreleased, r.reverted()]),
						who + ': the revert before the release'
					).to.equal(INVALID);
				}
			});

			it('P5. the parser takes the row with exactly kind, digest, conflictTxid, inputIndex and height, a 32-byte conflict other than the candidate, an input of the release other than the shared one, and a height of at least 1 (v1.1 item 7)', async () => {
				const x = await pair();
				const [g, k] = await both();
				for (const [who, r, i] of [
					['giver', g, x.G],
					['taker', k, x.K]
				] as const) {
					const inputs = releaseInputs(x, i);
					expect(
						reads([...r.base, r.reverted()]),
						who + ': the row reads'
					).to.equal('ok');
					const bad: [string, Row][] = [
						['an extra key', { ...r.reverted(), extra: 1 }],
						[
							'no height',
							(({ height: _h, ...rest }): Row => rest)(r.reverted())
						],
						[
							'no conflictTxid',
							(({ conflictTxid: _c, ...rest }): Row => rest)(r.reverted())
						],
						['a 31-byte conflict', r.reverted({ txid: 'c0'.repeat(31) })],
						['an uppercase conflict', r.reverted({ txid: 'C0'.repeat(32) })],
						['the candidate as its own conflict', r.reverted({ txid: x.cand })],
						['the shared input', r.reverted({ inputIndex: inputs.shared })],
						[
							'an input the candidate does not have',
							r.reverted({ inputIndex: 7 })
						],
						['a height of 0', r.reverted({ height: 0 })],
						['a height of 1.5', r.reverted({ height: 1.5 })],
						[
							'a height as text',
							{ ...r.reverted(), height: String(PAIR_HEIGHT) }
						]
					];
					for (const [what, row] of bad)
						expect(reads([...r.base, row]), who + ': ' + what).to.equal(
							INVALID
						);
					expect(
						reads([...r.base, r.reverted({ height: 1 })]),
						who + ': a height of 1 reads'
					).to.equal('ok');
				}
			});

			it('P6. after it the parser refuses every lock row, conversion-confirmed, conversion-funded and conversion-unanswered (section 1, v1.1 item 2)', async () => {
				const [g, k] = await both();
				for (const [who, r] of [
					['giver', g],
					['taker', k]
				] as const) {
					const rows = [
						['peer', r.lock.peer],
						['local', r.lock.local],
						['reconcile', r.lock.reconcile]
					] as const;
					for (const [what, row] of rows)
						expect(
							reads([...r.base, row]),
							who + ': a ' + what + ' lock row reads before'
						).to.equal('ok');
					const reverted = [...r.base, r.reverted()];
					expect(reads(reverted), who + ': the revert reads').to.equal('ok');
					for (const [what, row] of rows) {
						expect(
							reads([...reverted, row]),
							who + ': a ' + what + ' lock row after the revert'
						).to.equal(INVALID);
					}
					expect(
						reads([...reverted, r.lock.local, r.lock.peer, r.lock.confirmed]),
						who + ': the confirmation after the revert'
					).to.equal(INVALID);
				}
				// The giver's two 4c1 rows (the taker has neither).
				expect(g.funded, "the giver's conversion-funded").to.not.equal(
					undefined
				);
				const unanswered = { kind: 'conversion-unanswered', digest: g.digest };
				for (const [what, row] of [
					['conversion-funded', g.funded!],
					['conversion-unanswered', unanswered]
				] as const) {
					expect(
						reads([...g.base, row]),
						'giver: ' + what + ' reads before the revert'
					).to.equal('ok');
					expect(
						reads([...g.base, g.reverted(), row]),
						'giver: ' + what + ' after the revert'
					).to.equal(INVALID);
				}
			});

			it('P7. after it, and only after it, the parser takes conversion-revert-told and conversion-reverted-confirmed once each, in either order, the latter naming the candidate (v1.1 item 7)', async () => {
				const [g, k] = await both();
				for (const [who, r] of [
					['giver', g],
					['taker', k]
				] as const) {
					const reverted = [...r.base, r.reverted()];
					expect(
						reads([...reverted, r.told, r.residual()]),
						who + ': told, then the residual'
					).to.equal('ok');
					expect(
						reads([...reverted, r.residual(), r.told]),
						who + ': the residual, then told'
					).to.equal('ok');
					for (const [what, list] of [
						['told twice', [...reverted, r.told, r.told]],
						['the residual twice', [...reverted, r.residual(), r.residual()]],
						['told before the revert', [...r.base, r.told]],
						['the residual before the revert', [...r.base, r.residual()]],
						[
							'the residual naming the parent',
							[...reverted, r.residual({ txid: r.parent })]
						],
						[
							'the residual with an extra key',
							[...reverted, r.residual({ extra: 1 })]
						],
						[
							'the residual with a block hash (v1.4 item 1)',
							[...reverted, r.residual({ blockHash: OTHER_BLOCK })]
						],
						['told with an extra key', [...reverted, { ...r.told, extra: 1 }]]
					] as const)
						expect(reads(list), who + ': ' + what).to.equal(INVALID);
				}
			});

			it('P8. the parser takes the residual only at a block height: a safe integer of at least 1 (v1.1 item 7; pins p-residual-height)', async () => {
				const [g, k] = await both();
				for (const [who, r] of [
					['giver', g],
					['taker', k]
				] as const) {
					const reverted = [...r.base, r.reverted()];
					expect(
						reads([...reverted, r.residual({ height: 1 })]),
						who + ': a residual at height 1 reads'
					).to.equal('ok');
					for (const [what, height] of [
						['a height of 0', 0],
						['a height of 1.5', 1.5],
						['a height as text', String(PAIR_HEIGHT + 30)]
					] as const)
						expect(
							reads([...reverted, r.residual({ height })]),
							who + ': the residual with ' + what
						).to.equal(INVALID);
				}
			});

			it('H1. the revert after a release goes through the hook at the giver and at the taker: one conversion-reverted row each with exactly the conflict, the scope reads, and neither side is quiet (sections 1 and 8)', async () => {
				const x = await releasedPair(s, kind);
				for (const i of [x.G, x.K])
					expect(
						quietOf(x, i),
						'side ' + i + ' is quiet while released'
					).to.equal(true);
				for (const i of [x.G, x.K]) {
					const conflict = conflictOf(x, i);
					expect(
						conflict.inputIndex,
						'side ' + i + "'s conflict input"
					).to.not.equal(releaseInputs(x, i).shared);
					expect(await revertSide(x, i), 'side ' + i + ' reverts').to.equal(
						'ok'
					);
					expect(
						revertRows(x, i),
						'side ' + i + "'s one conversion-reverted row"
					).to.deep.equal([expectedRevertRow(x, i, conflict)]);
					expect(scopeReads(x, i), 'side ' + i + "'s scope reads").to.equal(
						'ok'
					);
					expect(
						x.p.stores[i].releasedFinalConversions(x.p.id),
						'side ' + i + ' has no release left'
					).to.deep.equal([]);
				}
				for (const i of [x.G, x.K])
					expect(quietOf(x, i), 'side ' + i + ' is not quiet').to.equal(false);
			});

			it('H2. the SS writer refuses a second revert of the digest with "Conversion exits were reverted" and writes nothing (v1.1 item 2)', async () => {
				const x = await releasedPair(s, kind);
				expect(await revertSide(x, x.G), 'the giver reverts').to.equal('ok');
				const kinds = scopeKinds(x, x.G);
				for (const conflict of [
					conflictOf(x, x.G),
					conflictOf(x, x.G, { txid: CONFLICT_TXID.replace(/^c0/, 'c1') })
				])
					expect(
						writeRevert(x, x.G, conflict),
						'a second revert at the giver'
					).to.equal('throws: ' + REVERT_TEXTS.reverted);
				expect(scopeKinds(x, x.G), 'nothing written').to.deep.equal(kinds);
				expect(scopeReads(x, x.G), 'the scope reads').to.equal('ok');
			});
		});
});
