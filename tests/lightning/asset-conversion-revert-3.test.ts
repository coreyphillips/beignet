/**
 * #2151 Step 6a, contract section 9 V2 as amended by v1.1 items 1 and 6
 * and v1.2 item 3: what a reverted conversion is to the readers of the
 * `conversion` scope. Each case runs on both pairs: the plain parent (a
 * conversion to an asset) and the asset parent (to bitcoin).
 *
 * - V2a: not released (SS 4119), not pending (SS 2937), no released
 *   attempt (SS 4335), while its claim data stay readable.
 * - V2b: a later conversion's preconditions pass; its withdrawal before
 *   release neither drops nor refuses the reverted one (SS 4773), and its
 *   drop is told (SS 4335, the told pass).
 * - V2c: the reverted conversion's reservations are released (SS 1171).
 * - V2d: the attempt record is closed with the revert's reason, and no
 *   host hears abandonConversion.
 * - V2e and V2f: a crash between the row and the close (M1, v1.2 item
 *   3): the hook still ends quiet and tells the host, and the next start
 *   (V2e) or the same process's first use (V2f, the orphan guard) closes
 *   the record with the revert's reason, never RESTART, with no
 *   abandonConversion.
 */
import { expect } from 'chai';
import sinon from 'sinon';
import { finalBranchReaders } from '../../src/lightning/storage/final-branch-readers';
import { scratch } from './helpers/channel-type-pairs';
import { eventOf, walletOutpointsOf } from './helpers/conversion-funding';
import { abandoned, STUB_COIN } from './helpers/conversion-managers';
import { conversionEvents } from './helpers/conversion-signing';
import {
	releasedPair,
	settleLong,
	type IExitPair
} from './helpers/conversion-two-exits';
import {
	DIRECTION,
	PAIRS,
	quietOf,
	startAgain
} from './helpers/conversion-lock';
import {
	digestOf,
	lastAttemptRow,
	releasedAttemptOf,
	REVERT_BASE_TEXTS,
	REVERT_TEXTS,
	revertBoth,
	revertCallsOf,
	revertedPair,
	revertSide,
	scopeKinds
} from './helpers/conversion-revert';

const CRASH = 'crash between the row and the close';

describe('Asset conversion revert 3 (#2151 Step 6a, V2: the readers)', function () {
	this.timeout(150000);
	const s = scratch('conversion-revert-3-');
	after(() => s.release());
	afterEach(() => {
		sinon.restore();
		STUB_COIN.salt = '';
	});

	for (const kind of PAIRS)
		describe(`${kind} parent (${DIRECTION[kind]})`, () => {
			it('V2a. a reverted conversion is not released, not pending and no released attempt, while its exits and its lock data stay readable (section 2, v1.1 item 6, N6)', async () => {
				const x = await revertedPair(s, kind);
				for (const i of [x.G, x.K]) {
					const store = x.p.stores[i];
					const readers = finalBranchReaders(store)!;
					const digest = digestOf(x, i);
					expect(
						store.releasedFinalConversions(x.p.id),
						'side ' + i + ': not released'
					).to.deep.equal([]);
					expect(
						readers.releasedConversionAttempts(x.p.id),
						'side ' + i + ': no released attempt'
					).to.deep.equal([]);
					let parent = 'ok';
					try {
						readers.assetConversionParent(x.p.id);
					} catch (e) {
						parent = 'throws: ' + (e as Error).message;
					}
					expect(parent, 'side ' + i + ': not pending').to.equal('ok');
					expect(
						readers.finalConversion(x.p.id, digest)?.candidate.fundingTxid,
						'side ' + i + ': the exits stay readable'
					).to.equal(x.cand);
					expect(
						readers.conversionOfFunding(x.p.id, x.cand)?.digest,
						'side ' + i + ': the lock data stay readable'
					).to.equal(digest);
					expect(
						readers
							.finalFundingReferences(x.p.id)
							.some((f): boolean => f.txid === x.cand),
						'side ' + i + ': still a funding source'
					).to.equal(true);
				}
			});

			it('V2b. a later conversion starts; its withdrawal before release drops its own candidate only, refuses nothing, and its drop is told (section 2, SS 4773 and 4335)', async () => {
				const x = await revertedPair(s, kind);
				const marks = [0, 1].map((i): number => x.p.errors[i].length);
				// The later attempt ends at the giver's funding step.
				x.p.hosts[x.G].fundingSigner = 'decline';
				const later = await startAgain(x.p, 'revert-3-later');
				expect(later.run.start.error, 'the later start').to.equal(undefined);
				for (const i of [x.G, x.K]) {
					const reports = x.p.errors[i].slice(marks[i]);
					expect(
						reports.filter((e): boolean => e === REVERT_BASE_TEXTS.cannotDrop),
						'side ' + i + ': no refusal of the withdrawal'
					).to.deep.equal([]);
					expect(
						later.kinds[i],
						'side ' + i + ": the later attempt's own rows"
					).to.include.members(['conversion-exits', 'conversion-dropped']);
					expect(later.kinds[i], 'side ' + i + ': its drop is told').to.include(
						'conversion-told'
					);
					expect(
						lastAttemptRow(x, i).count % 2,
						'side ' + i + ': the later record is closed'
					).to.equal(0);
					const reverted = digestOf(x, i);
					expect(
						conversionEvents(x.p.stores[i], x.p.id)
							.filter((e): boolean => e.kind === 'conversion-dropped')
							.map((e): string => String(e.digest)),
						'side ' + i + ': the reverted conversion is not dropped'
					).to.not.include(reverted);
				}
			});

			it("V2c. the reverted conversion releases its reservations: the giver's coin is no longer reserved (Q9, SS 1171)", async () => {
				const x = await releasedPair(s, kind);
				const reserved = (
					eventOf(x.p.stores[x.G], x.p.id, 'funding-reserved') as unknown as {
						localOutpoints: string[];
					}
				).localOutpoints;
				expect(reserved.length, "the giver's reservation").to.be.at.least(1);
				for (const o of reserved)
					expect(
						walletOutpointsOf(x.p.stores[x.G]).has(o),
						'reserved while released: ' + o
					).to.equal(true);
				await revertBoth(x);
				for (const o of reserved)
					expect(
						walletOutpointsOf(x.p.stores[x.G]).has(o),
						'released at the revert: ' + o
					).to.equal(false);
			});

			it("V2d. the attempt record is closed with the revert's reason at the revert, and no host hears abandonConversion (section 1, v1.1 item 1)", async () => {
				const x = await releasedPair(s, kind);
				const before = [0, 1].map(
					(i): number => abandoned(x.p, i as 0 | 1).length
				);
				for (const i of [x.G, x.K])
					expect(
						lastAttemptRow(x, i),
						'side ' + i + ': the record is open while released'
					).to.include({ kind: 'conversion-attempt' });
				await revertBoth(x);
				for (const i of [x.G, x.K]) {
					const row = lastAttemptRow(x, i);
					expect(row.count % 2, 'side ' + i + ': closed').to.equal(0);
					expect(
						{ kind: row.kind, reason: row.reason, attempt: row.attempt },
						'side ' + i + ': the close'
					).to.deep.equal({
						kind: 'conversion-withdrawn',
						reason: REVERT_TEXTS.reason,
						attempt: releasedAttemptOf(x, i)
					});
					expect(
						abandoned(x.p, i).slice(before[i]),
						'side ' + i + ': no abandonConversion'
					).to.deep.equal([]);
				}
			});

			/**
			 * Side G reverts with its attempt record's close failing after the
			 * row: the row is on disk, the record open (v1.2 item 3: the row is
			 * the commit point). Asserted, with the hook's own steps after it.
			 */
			const crashedRevert = async (
				x: IExitPair
			): Promise<{ before: number }> => {
				const G = x.G;
				const store = x.p.stores[G] as unknown as {
					requireConversionAttemptWriter(): void;
				};
				const writer = store.requireConversionAttemptWriter;
				let crashed = 0;
				sinon.stub(store, 'requireConversionAttemptWriter').callsFake(function (
					this: unknown
				): void {
					if (!crashed++) throw new Error(CRASH);
					writer.call(this);
				});
				const before = abandoned(x.p, G).length;
				const mark = x.p.errors[G].length;
				expect(await revertSide(x, G), 'the giver reverts').to.equal('ok');
				await settleLong(x.p);
				sinon.restore();
				expect(crashed, 'the close was tried').to.be.at.least(1);
				expect(scopeKinds(x, G), 'the row is on disk').to.include(
					'conversion-reverted'
				);
				expect(lastAttemptRow(x, G).kind, 'the record is open').to.equal(
					'conversion-attempt'
				);
				expect(
					x.p.errors[G].slice(mark).some((e): boolean => e.includes(CRASH)),
					'the failed close is reported'
				).to.equal(true);
				expect(revertCallsOf(x, G), 'the host is told').to.have.length(1);
				return { before };
			};

			/** Side G's record is closed with the revert's reason and its host heard no abandonConversion. */
			const closedByRevert = (
				x: IExitPair,
				before: number,
				when: string
			): void => {
				const row = lastAttemptRow(x, x.G);
				expect(
					{ open: row.count % 2, kind: row.kind, reason: row.reason },
					when +
						": the record is closed with the revert's reason, never RESTART"
				).to.deep.equal({
					open: 0,
					kind: 'conversion-withdrawn',
					reason: REVERT_TEXTS.reason
				});
				expect(
					abandoned(x.p, x.G).slice(before),
					when + ': no abandonConversion'
				).to.deep.equal([]);
			};

			it("V2e. a crash between the row and the close: the next start closes the record with the revert's reason, never RESTART, tells no abandonConversion, and the channel is not quiet (M1, v1.1 item 1, v1.2 item 3)", async () => {
				const x = await releasedPair(s, kind);
				const { before } = await crashedRevert(x);
				await x.p.restart(x.G);
				await settleLong(x.p);
				closedByRevert(x, before, 'after the start');
				expect(quietOf(x, x.G), 'not quiet after the start').to.equal(false);
				await settleLong(x.p);
				closedByRevert(x, before, 'after the first use');
			});

			it("V2f. a crash between the row and the close: the same process ends quiet at once, and its first use closes the orphan record with the revert's reason and tells no abandonConversion (M1 amendment: the orphan guard; v1.2 item 3)", async () => {
				const x = await releasedPair(s, kind);
				const { before } = await crashedRevert(x);
				expect(quietOf(x, x.G), 'not quiet after the hook').to.equal(false);
				await settleLong(x.p);
				closedByRevert(x, before, 'after the first use');
			});

			it("V2g. a crash between the row and the close, then a start whose sweep cannot list the records: the first use, which would tell a pre-restart record's host, closes the orphan with the revert's reason and tells no abandonConversion (M1, the orphan guard; pins orphan-no-tell and orphan-untold)", async () => {
				const x = await releasedPair(s, kind);
				const { before } = await crashedRevert(x);
				const readers = finalBranchReaders(x.p.stores[x.G])!;
				await x.p.restart(x.G, (): void => {
					sinon
						.stub(readers, 'withdrawOpenConversionAttempts')
						.throws(new Error('listing failed'));
				});
				sinon.restore();
				await settleLong(x.p);
				expect(quietOf(x, x.G), 'not quiet at its first use').to.equal(false);
				await settleLong(x.p);
				closedByRevert(x, before, 'after the first use');
			});
		});
});
