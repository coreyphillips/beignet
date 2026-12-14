/**
 * #2151 Step 6c1, contract section 13 U1 to U6: the unreleased peer
 * (section 6, v1.1 item 12, v1.2 item 1). P6b's shape: the giver's
 * tx_signatures never reach the taker, so only the giver released. Its
 * own verdict at depth, answered "Asset conversion candidate is not
 * released here", reverts it. Each case runs on both pairs: the plain
 * parent (a conversion to an asset) and the asset parent (to bitcoin). U4
 * and U5 are guards, each with U1's shape as its positive control in the
 * same run; U2 has one too. U6 is v1.2 item 1's failed hook.
 */
import { expect } from 'chai';
import sinon from 'sinon';
import * as bitcoin from 'bitcoinjs-lib';
import type { ChannelManager } from '../../src/lightning/channel/channel-manager';
import { scratch } from './helpers/channel-type-pairs';
import { PAIR_HEIGHT } from './helpers/conversion-managers';
import { kindsOf } from './helpers/conversion-funding';
import {
	DIRECTION,
	expectPayment,
	PAIRS,
	quietOf
} from './helpers/conversion-lock';
import { revertCallsOf, revertCtxOf } from './helpers/conversion-revert';
import { settleLong } from './helpers/conversion-two-exits';
import {
	CONFLICT_HEIGHT,
	CONFLICT_TEXTS,
	acksFrom,
	blockOn,
	countOf,
	factsOf,
	injectAck,
	isAck,
	reportsSince,
	revertedRows,
	verdictOn,
	writeLocalLockRow
} from './helpers/conversion-conflict';
import {
	cancelPair,
	cancelPortOf,
	type ICancelPair
} from './helpers/conversion-cancel';

const UNKNOWN = CONFLICT_TEXTS.unknown;

/** A conflict on the giver's own coin, a real transaction. */
function giverConflict(x: ICancelPair, salt = 0): bitcoin.Transaction {
	const f = factsOf(x, x.G);
	const n = f.localInputs[0];
	const tx = new bitcoin.Transaction();
	tx.version = 2;
	tx.addInput(
		Buffer.from(f.unsigned.ins[n].hash),
		f.unsigned.ins[n].index,
		0xfffffffd
	);
	tx.addOutput(
		Buffer.from('0014' + 'cd'.repeat(19) + (0x20 + salt).toString(16), 'hex'),
		Number(f.values[n]) - 3000
	);
	tx.setWitness(0, [Buffer.alloc(64, 7)]);
	return tx;
}

/** The unreleased pair, its giver's verdict on its own coin given; requests go to the taker. */
async function unreleased(
	s: ReturnType<typeof scratch>,
	kind: 'plain' | 'asset'
): Promise<{ x: ICancelPair; conflict: string; index: number }> {
	const x = await cancelPair(s, kind, {}, { shape: 'unreleased' });
	return {
		x,
		conflict: giverConflict(x).getId(),
		index: factsOf(x, x.G).localInputs[0]
	};
}

/** The giver's revert hook, counted (a spy through a cast); `fail` throws on the first calls. */
function spyHook(m: ChannelManager, fail = 0): { calls: number } {
	const target = m as unknown as {
		revertConversion: (...a: unknown[]) => unknown;
	};
	const original = target.revertConversion;
	expect(original, 'not implemented: ChannelManager.revertConversion').to.be.a(
		'function'
	);
	const out = { calls: 0 };
	target.revertConversion = function (this: unknown, ...a: unknown[]): unknown {
		out.calls++;
		if (out.calls <= fail) throw new Error('disk full');
		return original.apply(this, a);
	};
	return out;
}

/** U1's assertions on the giver: one revert naming the conflict, its host told once with localInput. */
function expectRevertedGiver(
	x: ICancelPair,
	conflict: string,
	index: number,
	what: string
): void {
	expect(revertedRows(x, x.G), what + ': the giver reverted').to.deep.equal([
		{ conflictTxid: conflict, inputIndex: index, height: CONFLICT_HEIGHT }
	]);
}

describe('Asset conversion cancel 6 (#2151 Step 6c1, U: the unreleased peer)', function () {
	this.timeout(150000);
	const s = scratch('conversion-cancel-6-');
	after(() => s.release());
	afterEach(() => sinon.restore());

	for (const kind of PAIRS)
		describe(`${kind} parent (${DIRECTION[kind]})`, () => {
			it("U1. the taker answers unknown to the giver's request: the giver reverts on its own verdict, reports reverted only, tells its host once with localInput, and once the taker's attempt ends a payment goes each way (section 6, v1.1 item 12)", async () => {
				const { x, conflict, index } = await unreleased(s, kind);
				const mark = x.p.link.sent.length;
				const errors = x.p.errors[x.G].length;
				verdictOn(x, x.G, conflict, index);
				await settleLong(x.p);
				expect(
					acksFrom(x, x.K, mark).map((a): unknown[] => [a.agreed, a.reason]),
					"the taker's answer"
				).to.deep.equal([[false, UNKNOWN]]);
				expectRevertedGiver(x, conflict, index, 'U1');
				expect(
					reportsSince(x, x.G, errors).filter((e): boolean =>
						e.startsWith('Asset conversion')
					),
					"the giver's reports"
				).to.deep.equal([CONFLICT_TEXTS.conflicted, CONFLICT_TEXTS.reverted]);
				await settleLong(x.p);
				expect(
					revertCallsOf(x, x.G).map((c): unknown => revertCtxOf(c).localInput),
					'member 14 once'
				).to.deep.equal([true]);
				expect(quietOf(x, x.G), 'the giver: quiet ends').to.equal(false);
				for (const k of [
					'conversion-released',
					'conversion-conflict',
					'conversion-reverted'
				])
					expect(kindsOf(x.p, x.K), 'the taker: no ' + k).to.not.include(k);
				// The taker's attempt ends at the disconnect.
				x.p.disconnect();
				await x.p.reconnect();
				await settleLong(x.p);
				expect(quietOf(x, x.K), 'the taker: not quiet').to.equal(false);
				await expectPayment(x, x.G, kind + '-u1-g');
				await expectPayment(x, x.K, kind + '-u1-k');
			});

			it("U2. the request, then our local row, then the taker's unknown: nothing is written, the hook is never called, refused is reported once and cannotRevert never; U1's shape reverts (v1.1 item 12, v1.2 item 1)", async () => {
				const { x, conflict, index } = await unreleased(s, kind);
				x.p.link.hold((m): boolean => m.from === x.K && isAck(m));
				verdictOn(x, x.G, conflict, index);
				await settleLong(x.p);
				writeLocalLockRow(x, x.G);
				const hook = spyHook(x.p.managers[x.G]);
				const errors = x.p.errors[x.G].length;
				x.p.link.clearRules();
				x.p.link.release();
				await settleLong(x.p);
				expect(revertedRows(x, x.G), 'no revert').to.deep.equal([]);
				expect(hook.calls, 'the hook is never called').to.equal(0);
				const reports = reportsSince(x, x.G, errors);
				expect(
					reports.filter(
						(e): boolean => e === CONFLICT_TEXTS.refused + UNKNOWN
					),
					'refused once'
				).to.have.length(1);
				expect(
					reports.filter((e): boolean =>
						e.startsWith(CONFLICT_TEXTS.cannotRevert)
					),
					'never cannotRevert'
				).to.deep.equal([]);
				const control = await unreleased(s, kind);
				verdictOn(control.x, control.x.G, control.conflict, control.index);
				await settleLong(control.x.p);
				expectRevertedGiver(
					control.x,
					control.conflict,
					control.index,
					'positive control'
				);
			});

			it("U3. an agreed = 0 with another reason does not revert; the next block asks again and the taker's unknown does (section 6)", async () => {
				const { x, conflict, index } = await unreleased(s, kind);
				x.p.link.drop((m): boolean => m.from === x.K && isAck(m), true);
				verdictOn(x, x.G, conflict, index);
				await settleLong(x.p);
				injectAck(x, x.K, x.cand, false, CONFLICT_TEXTS.notDeep);
				await settleLong(x.p);
				expect(revertedRows(x, x.G), 'another reason').to.deep.equal([]);
				expect(
					countOf(x, x.G, CONFLICT_TEXTS.refused + CONFLICT_TEXTS.notDeep),
					'refused with it'
				).to.equal(1);
				await blockOn(x, x.G, PAIR_HEIGHT + 1);
				expectRevertedGiver(x, conflict, index, 'positive control');
			});

			it('U4. an unprompted unknown with no request pending does not revert; the next ask does (guard, section 6, v1.1 item 12)', async () => {
				const { x, conflict, index } = await unreleased(s, kind);
				x.p.link.drop((m): boolean => m.from === x.K && isAck(m), true);
				verdictOn(x, x.G, conflict, index);
				await settleLong(x.p);
				// Our pending request ends with another reason, so none is pending.
				injectAck(x, x.K, x.cand, false, CONFLICT_TEXTS.notDeep);
				await settleLong(x.p);
				injectAck(x, x.K, x.cand, false, UNKNOWN);
				await settleLong(x.p);
				expect(revertedRows(x, x.G), 'unprompted').to.deep.equal([]);
				await blockOn(x, x.G, PAIR_HEIGHT + 1);
				expectRevertedGiver(x, conflict, index, 'positive control');
			});

			it('U5. an unknown naming another candidate does not revert; the held answer naming ours does (guard, section 6, v1.1 item 12)', async () => {
				const { x, conflict, index } = await unreleased(s, kind);
				x.p.link.hold((m): boolean => m.from === x.K && isAck(m));
				verdictOn(x, x.G, conflict, index);
				await settleLong(x.p);
				x.p.link.clearRules();
				injectAck(x, x.K, giverConflict(x, 1).getId(), false, UNKNOWN);
				await settleLong(x.p);
				expect(revertedRows(x, x.G), 'another candidate').to.deep.equal([]);
				x.p.link.release();
				await settleLong(x.p);
				expectRevertedGiver(x, conflict, index, 'positive control');
			});

			it('U6. our hook throws on the unknown path: it is logged, refused is reported with the reason and cannotRevert never, and the next block asks again and reverts (v1.2 item 1)', async () => {
				const { x, conflict, index } = await unreleased(s, kind);
				const hook = spyHook(x.p.managers[x.G], 1);
				const errors = x.p.errors[x.G].length;
				verdictOn(x, x.G, conflict, index);
				await settleLong(x.p);
				expect(hook.calls, 'the hook was called').to.equal(1);
				expect(revertedRows(x, x.G), 'not reverted').to.deep.equal([]);
				const reports = reportsSince(x, x.G, errors);
				expect(
					reports.filter(
						(e): boolean => e === CONFLICT_TEXTS.refused + UNKNOWN
					),
					'refused with the reason'
				).to.have.length(1);
				expect(
					reports.filter((e): boolean =>
						e.startsWith(CONFLICT_TEXTS.cannotRevert)
					),
					'never cannotRevert'
				).to.deep.equal([]);
				expect(
					cancelPortOf(x, x.G)
						.logs.filter(
							(l): boolean => l.action === 'conversion_conflict_revert_failed'
						)
						.map((l): boolean => JSON.stringify(l.data).includes('disk full')),
					'logged with the message'
				).to.deep.equal([true]);
				await blockOn(x, x.G, PAIR_HEIGHT + 1);
				expect(hook.calls, 'asked again').to.equal(2);
				expectRevertedGiver(x, conflict, index, 'the next block');
			});
		});
});
