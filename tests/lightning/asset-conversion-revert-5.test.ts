/**
 * #2151 Step 6a, contract section 9 V4 as amended by v1.1 items 15 and 16
 * and v1.2 item 4: the host's member 14, `revertConversionFunding`. Each
 * pair case runs on both pairs: the plain parent (a conversion to an
 * asset) and the asset parent (to bitcoin).
 *
 * - O1: told once per revert, with the full context (v1.1 item 15), and
 *   a `conversion-revert-told` row once it answers.
 * - O2: replayed at each start until the told row is on disk, by the pass
 *   ACT `sweep` queues (v1.2 item 4).
 * - O3: a throw is reported with "Asset conversion host revert failed: "
 *   and retried at the next start.
 * - O4: a host without the member, or with one that is not a function,
 *   no longer completes the conversion host, so bit 463 is not set.
 */
import { expect } from 'chai';
import sinon from 'sinon';
import { Feature } from '../../src/lightning/features/flags';
import { finalBranchReaders } from '../../src/lightning/storage/final-branch-readers';
import {
	completeRecoveryHost,
	finalTestNode,
	type IFinalTestNode
} from './helpers/asset-conversion-node';
import { scratch } from './helpers/channel-type-pairs';
import { completeAssetConversionHost } from './helpers/conversion-modules';
import { never } from './helpers/conversion-managers';
import {
	releasedPair,
	settleLong,
	type IExitPair
} from './helpers/conversion-two-exits';
import { DIRECTION, PAIRS, reportsOf } from './helpers/conversion-lock';
import {
	digestOf,
	expectedRevertCtx,
	REVERT_TEXTS,
	revertCallsOf,
	revertCtxOf,
	revertRows,
	revertSide
} from './helpers/conversion-revert';

/** Side i's `conversion-revert-told` rows, as written. */
const toldRows = (x: IExitPair, i: 0 | 1): Record<string, unknown>[] =>
	revertRows(x, i, 'conversion-revert-told');

describe('Asset conversion revert 5 (#2151 Step 6a, V4: the host)', function () {
	this.timeout(150000);
	const s = scratch('conversion-revert-5-');
	after(() => s.release());
	afterEach(() => sinon.restore());

	for (const kind of PAIRS)
		describe(`${kind} parent (${DIRECTION[kind]})`, () => {
			it('O1. each side tells its host once, with the full context, and writes conversion-revert-told once it answers (section 4, v1.1 item 15)', async () => {
				const x = await releasedPair(s, kind);
				for (const i of [x.G, x.K]) {
					expect(await revertSide(x, i), 'side ' + i + ' reverts').to.equal(
						'ok'
					);
					await settleLong(x.p);
				}
				for (const i of [x.G, x.K]) {
					const calls = revertCallsOf(x, i);
					expect(calls, 'side ' + i + ': told once').to.have.length(1);
					expect(
						revertCtxOf(calls[0]),
						'side ' + i + ': the context'
					).to.deep.equal(expectedRevertCtx(x, i));
					expect(toldRows(x, i), 'side ' + i + ': the told row').to.deep.equal([
						{ kind: 'conversion-revert-told', digest: digestOf(x, i) }
					]);
				}
				expect(
					revertCtxOf(revertCallsOf(x, x.G)[0]).localInput,
					"the giver's own input"
				).to.equal(true);
				expect(
					revertCtxOf(revertCallsOf(x, x.K)[0]).localInput,
					"the taker's peer input"
				).to.equal(false);
			});

			it('O2. a host that never answers is told again at each start until the told row is on disk, and not after it (section 4, v1.2 item 4)', async () => {
				const x = await releasedPair(s, kind);
				const G = x.G;
				x.p.hosts[G].lockRevert = (): Promise<void> => never();
				expect(await revertSide(x, G), 'the giver reverts').to.equal('ok');
				await settleLong(x.p);
				expect(revertCallsOf(x, G), 'told at the revert').to.have.length(1);
				expect(toldRows(x, G), 'no told row').to.deep.equal([]);
				await x.p.restart(G);
				await settleLong(x.p);
				expect(revertCallsOf(x, G), 'told again at the start').to.have.length(
					2
				);
				expect(
					revertCtxOf(revertCallsOf(x, G)[1]),
					"the start's context, rebuilt from disk"
				).to.deep.equal(expectedRevertCtx(x, G));
				expect(toldRows(x, G), 'still no told row').to.deep.equal([]);
				x.p.hosts[G].lockRevert = (): undefined => undefined;
				await x.p.restart(G);
				await settleLong(x.p);
				expect(revertCallsOf(x, G), 'told at the second start').to.have.length(
					3
				);
				expect(toldRows(x, G), 'the told row').to.have.length(1);
				await x.p.restart(G);
				await settleLong(x.p);
				expect(revertCallsOf(x, G), 'not told after the row').to.have.length(3);
			});

			it('O3. a host that throws is reported once with "Asset conversion host revert failed: " and the message, and retried at the next start until it lands (section 4)', async () => {
				const x = await releasedPair(s, kind);
				const G = x.G;
				let throws = true;
				x.p.hosts[G].lockRevert = (): undefined => {
					if (throws) throw new Error('receipts held');
					return undefined;
				};
				expect(await revertSide(x, G), 'the giver reverts').to.equal('ok');
				await settleLong(x.p);
				expect(
					reportsOf(x, G, REVERT_TEXTS.hostFailed),
					'reported'
				).to.deep.equal([REVERT_TEXTS.hostFailed + 'receipts held']);
				expect(toldRows(x, G), 'no told row').to.deep.equal([]);
				throws = false;
				await x.p.restart(G);
				await settleLong(x.p);
				expect(revertCallsOf(x, G), 'retried at the start').to.have.length(2);
				expect(toldRows(x, G), 'the told row').to.have.length(1);
				expect(
					reportsOf(x, G, REVERT_TEXTS.hostFailed),
					'no new report'
				).to.have.length(1);
			});
		});

	for (const kind of PAIRS)
		describe(`${kind} parent (${DIRECTION[kind]}), the replay`, () => {
			it('O5. a host that never answers is told again at a start whose sweep cannot list the records (v1.2 item 4; pins replay-unswept)', async () => {
				const x = await releasedPair(s, kind);
				const G = x.G;
				x.p.hosts[G].lockRevert = (): Promise<void> => never();
				expect(await revertSide(x, G), 'the giver reverts').to.equal('ok');
				await settleLong(x.p);
				expect(revertCallsOf(x, G), 'told at the revert').to.have.length(1);
				const readers = finalBranchReaders(x.p.stores[G])!;
				await x.p.restart(G, (): void => {
					sinon
						.stub(readers, 'withdrawOpenConversionAttempts')
						.throws(new Error('listing failed'));
				});
				sinon.restore();
				await settleLong(x.p);
				expect(
					revertCallsOf(x, G),
					'told again at the start, its listing failed'
				).to.have.length(2);
				expect(
					revertCtxOf(revertCallsOf(x, G)[1]),
					"the start's context, rebuilt from disk"
				).to.deep.equal(expectedRevertCtx(x, G));
			});
		});

	describe('O4. the gate (section 4, v1.1 item 16)', () => {
		const nodes: IFinalTestNode[] = [];
		after(() => {
			for (const n of nodes) n.close();
		});
		const complete = (host: unknown): boolean =>
			completeAssetConversionHost()(host);

		it('refuses a host without revertConversionFunding, or with one that is not a function', () => {
			const host = completeRecoveryHost() as unknown as Record<string, unknown>;
			expect(complete(host), 'complete with member 14').to.equal(true);
			expect(
				complete({ ...host, revertConversionFunding: {} }),
				'not a function'
			).to.equal(false);
			delete host.revertConversionFunding;
			expect(complete(host), 'without member 14').to.equal(false);
		});

		it('sets neither bit 463 nor 462 on a generation 6 node whose host lacks revertConversionFunding, and 463 with it', () => {
			const bits = (
				host?: ReturnType<typeof completeRecoveryHost>
			): boolean[] => {
				const n = finalTestNode(6, host ? { host } : {});
				nodes.push(n);
				const local = n.node.getLocalFeatures();
				return [
					local.hasBit(Feature.OPTION_ASSET_CONVERSION),
					local.hasBit(Feature.OPTION_ASSET_CONVERSION + 1)
				];
			};
			expect(bits(), 'with member 14').to.deep.equal([false, true]);
			expect(
				bits(completeRecoveryHost([], 'revertConversionFunding')),
				'without member 14'
			).to.deep.equal([false, false]);
		});
	});
});
