/**
 * #2151 Step 6d, contract section 15 W4 and C1 to C17: the reservations of
 * the recorded child (section 3 as S3 amends it) and the bump's refusals
 * (section 4.2 as amended by v1.1: N1's check 6, M3's check 12 before
 * check 11). Each refusal is asserted by its text, with nothing written,
 * broadcast or asked of the host. "Both" cases run on the plain parent (a
 * conversion to an asset) and the asset parent (to bitcoin). N7 lists the
 * refusals C1 to C14 cover: notOffered, noMember, unreadable, reverted,
 * noReleased, notPayer, noOutput, notSigned, the six kinds of check 7,
 * closeStarted at check 8, cancelled, conflicted and notAbove.
 */
import { expect } from 'chai';
import sinon from 'sinon';
import * as bitcoin from 'bitcoinjs-lib';
import { scratch } from './helpers/channel-type-pairs';
import {
	PAIR_HEIGHT,
	type IConversionBumpContext
} from './helpers/conversion-managers';
import { eventOf, internalHash, plant } from './helpers/conversion-funding';
import { conversionEvents } from './helpers/conversion-signing';
import {
	adoptBoth,
	DIRECTION,
	lockRunOf,
	PAIRS,
	plantClose
} from './helpers/conversion-lock';
import { digestOf, revertSide } from './helpers/conversion-revert';
import {
	exitOn,
	report,
	settleLong,
	type IExitPair
} from './helpers/conversion-two-exits';
import {
	conflictTx,
	inputsOf,
	plantSimpleClose,
	verdictOn,
	writeLocalLockRow
} from './helpers/conversion-conflict';
import {
	cancelled,
	refusalKindOf,
	type ICancelPair
} from './helpers/conversion-cancel';
import { closeAt, holds, writeParentClosed } from './helpers/conversion-stuck';
import {
	BUMP_FEERATE,
	BUMP_TEXTS,
	bumpCallsOf,
	bumpOn,
	bumpPair,
	bumpRows,
	bumped,
	candidateOwnFee,
	outpointsOf,
	recordedChild,
	signedCandidate
} from './helpers/conversion-bump';

/** Side i's bump is refused with `text`; nothing is written, broadcast or asked. */
async function refused(
	x: ICancelPair,
	i: 0 | 1,
	text: string,
	what: string,
	options: { feeratePerKw?: number } = { feeratePerKw: BUMP_FEERATE }
): Promise<void> {
	const rows = bumpRows(x, i).length;
	const calls = bumpCallsOf(x, i).length;
	const casts = x.p.broadcasts[i].length;
	const out = await bumpOn(x, i, options);
	expect(out, what).to.deep.equal({ error: text });
	await settleLong(x.p);
	expect(bumpRows(x, i).length, what + ': no row').to.equal(rows);
	expect(bumpCallsOf(x, i).length, what + ': no host call').to.equal(calls);
	expect(x.p.broadcasts[i].length, what + ': no broadcast').to.equal(casts);
}

/** A planted close leaves side i's view. */
function unplantClose(x: Pick<IExitPair, 'p'>, i: 0 | 1): void {
	(
		x.p.managers[i] as unknown as {
			finalObservedClose: Map<string, unknown>;
		}
	).finalObservedClose.delete(x.p.id);
}

/** The candidate leaves side i's view again: no sighting, no depth. */
function unsee(x: IExitPair, i: 0 | 1): void {
	report(x, i, x.cand, undefined);
	x.p.managers[i].forgetFinalFundingConfirmation(x.p.channelId, x.cand);
}

/** A lone `reconcile` and a stuck row for side i's digest, planted as rows the parser takes. */
function plantStuck(x: IExitPair, i: 0 | 1): void {
	const digest = digestOf(x, i);
	const exits = conversionEvents(x.p.stores[i], x.p.id).find(
		(e): boolean => e.kind === 'conversion-exits'
	) as unknown as { candidate: { minimumDepth: number } };
	plant(x.p.stores[i], x.p.id, {
		kind: 'conversion-lock',
		digest,
		event: {
			kind: 'reconcile',
			terms: {
				channelId: x.p.id,
				txid: x.cand,
				outputIndex: x.candIndex,
				finalDigest: digest,
				minimumDepth: exits.candidate.minimumDepth
			}
		}
	});
	plant(x.p.stores[i], x.p.id, {
		kind: 'conversion-stuck',
		digest,
		conflictTxid: 'c3'.repeat(32),
		inputIndex: inputsOf(x, i)[0],
		height: PAIR_HEIGHT + 3
	});
}

describe('Asset conversion bump 2 (#2151 Step 6d, W4 and C: the reservations and the refusals)', function () {
	this.timeout(150000);
	const s = scratch('conversion-bump-2-');
	after(() => s.release());
	afterEach(() => sinon.restore());

	for (const kind of PAIRS)
		describe(`${kind} parent (${DIRECTION[kind]})`, () => {
			it("W4. the last child's input and output are held by loadFinalSpliceWalletOutpoints while released, and freed at the revert, the confirmation, the parent close and the stuck row (section 3, S3)", async () => {
				for (const end of [
					'the revert',
					'the confirmation',
					'the parent close',
					'the stuck row'
				] as const) {
					const x = await bumpPair(s, kind);
					await bumped(x, x.G);
					const child = recordedChild(x, x.G);
					const outpoints = [...outpointsOf(child), child.getId() + ':0'];
					expect(
						outpoints.map((o): boolean => holds(x, x.G, o)),
						end + ': held while released'
					).to.deep.equal([true, true]);
					if (end === 'the revert')
						expect(await revertSide(x, x.G), 'the giver reverts').to.equal(
							'ok'
						);
					else if (end === 'the confirmation') {
						const r = await lockRunOf(x.p);
						await adoptBoth(r);
					} else if (end === 'the parent close')
						expect(
							writeParentClosed(x, x.G, {
								txid: 'c2'.repeat(32),
								height: PAIR_HEIGHT + 20
							}),
							'fixture: the row'
						).to.equal('ok: true');
					else {
						plantStuck(x, x.G);
						expect(
							conversionEvents(x.p.stores[x.G], x.p.id).map(
								(e): string => e.kind
							),
							'fixture: the stuck row'
						).to.include('conversion-stuck');
					}
					expect(
						outpoints.map((o): boolean => holds(x, x.G, o)),
						end + ': freed'
					).to.deep.equal([false, false]);
				}
			});

			it('C1. a manager whose host lacks the conversion members refuses with notOffered (section 4.2 check 1)', async () => {
				const x = await bumpPair(s, kind);
				x.p.crash(x.G, { conversion: false });
				await x.p.reconnect();
				await settleLong(x.p);
				await refused(x, x.G, BUMP_TEXTS.notOffered, 'no complete host');
			});

			it("C2, C6 and C13. a host without member 16 refuses noMember; the taker, which pays no fee, notPayer; an unknown channel noReleased; a target at or below the candidate's own rate notAbove, also from the estimate, and one sat/kw above it goes (section 4.2 checks 2, 3, 4 and 13)", async () => {
				const x = await bumpPair(s, kind);
				const dual = x.p.dualFunding[x.G] as unknown as Record<string, unknown>;
				const member = dual.signConversionBump;
				delete dual.signConversionBump;
				await refused(x, x.G, BUMP_TEXTS.noMember, 'no member 16');
				dual.signConversionBump = member;
				await refused(x, x.K, BUMP_TEXTS.notPayer, 'the taker');
				const other = 'ee'.repeat(32);
				const unknown = {
					p: { ...x.p, id: other, channelId: Buffer.from(other, 'hex') }
				};
				expect(await bumpOn(unknown, x.G), 'an unknown channel').to.deep.equal({
					error: BUMP_TEXTS.noReleased
				});
				const weight = signedCandidate(x, x.G).weight();
				const fee = candidateOwnFee(x, x.G);
				const atRate = Number((fee * 1000n) / BigInt(weight));
				await refused(x, x.G, BUMP_TEXTS.notAbove, 'the default estimate', {});
				await refused(x, x.G, BUMP_TEXTS.notAbove, '1000 sat/kw', {
					feeratePerKw: 1000
				});
				await refused(x, x.G, BUMP_TEXTS.notAbove, "the candidate's own rate", {
					feeratePerKw: atRate
				});
				const out = await bumpOn(x, x.G, { feeratePerKw: atRate + 1 });
				expect(out.error, 'one sat/kw above it goes').to.equal(undefined);
				expect(bumpCallsOf(x, x.G)[0].feeratePerKw).to.equal(atRate + 1);
			});

			it('C3. a released entry whose scope does not read refuses with its unreadable text; a reverted conversion "Asset conversion was reverted"; an adopted one noReleased (section 4.2 check 3)', async () => {
				const x = await bumpPair(s, kind);
				const digest = String(
					eventOf(x.p.stores[x.G], x.p.id, 'conversion-exits')!.digest
				);
				plant(x.p.stores[x.G], x.p.id, { kind: 'conversion-other', digest });
				x.p.crash(x.G);
				await x.p.reconnect();
				await settleLong(x.p);
				await refused(
					x,
					x.G,
					BUMP_TEXTS.unreadable + 'Invalid conversion exits',
					'unreadable'
				);
				const y = await bumpPair(s, kind);
				expect(await revertSide(y, y.G), 'the giver reverts').to.equal('ok');
				await settleLong(y.p);
				await refused(y, y.G, BUMP_TEXTS.reverted, 'reverted');
				const z = await bumpPair(s, kind);
				const r = await lockRunOf(z.p);
				await adoptBoth(r);
				for (const i of [z.G, z.K])
					await refused(z, i, BUMP_TEXTS.noReleased, 'side ' + i + ', adopted');
			});

			it('C5. a release with no localOutputs (written before 6d) refuses noOutput, asking nothing (section 4.2 check 5, section 13)', async () => {
				const x = await bumpPair(s, kind);
				const store = x.p.stores[x.G];
				const read = store.releasedFinalConversions.bind(store);
				sinon.stub(store, 'releasedFinalConversions').callsFake(
					(id: string): ReturnType<typeof read> =>
						read(id).map((r): typeof r => {
							const funding = { ...r.funding } as unknown as Record<
								string,
								unknown
							>;
							delete funding.localOutputs;
							return { ...r, funding: funding as unknown as typeof r.funding };
						})
				);
				x.p.crash(x.G);
				await x.p.reconnect();
				await settleLong(x.p);
				await refused(x, x.G, BUMP_TEXTS.noOutput, 'no localOutputs');
			});

			it('C6b. a giver released and unfunded (the taker silent) refuses notSigned (section 4.2 check 6, N1)', async () => {
				const x = await bumpPair(s, kind, {}, { shape: 'taker-held' });
				await refused(x, x.G, BUMP_TEXTS.notSigned, 'unfunded');
			});

			it("C7. each kind of check 7 refuses in the bump's words: a sighting at a height, a confirmed close, the hook's unexpected throw (unreadable), an exit requested, our local on disk, and (plain) a simple close started (section 4.2 check 7)", async () => {
				const x = await bumpPair(s, kind);
				report(x, x.G, x.cand, PAIR_HEIGHT + 1, false);
				await settleLong(x.p);
				await refused(x, x.G, BUMP_TEXTS.inBlock, 'a sighting at a height');
				unsee(x, x.G);
				plantClose(x, x.G, x.parent + ':' + x.parentIndex);
				await refused(x, x.G, BUMP_TEXTS.closedChannel, 'a confirmed close');
				unplantClose(x, x.G);
				const checks = x.p.managers[x.G] as unknown as {
					revertChecks: () => unknown;
				};
				sinon.stub(checks, 'revertChecks').throws(new Error('disk I/O error'));
				expect(refusalKindOf(x.p.managers[x.G], x.p.id), 'other').to.deep.equal(
					{ kind: 'other', text: 'disk I/O error' }
				);
				await refused(
					x,
					x.G,
					BUMP_TEXTS.unreadable + 'disk I/O error',
					'the hook throws'
				);
				sinon.restore();
				x.p.stores[x.G].requestFinalOpeningExit(x.p.id, internalHash(x.parent));
				await refused(x, x.G, BUMP_TEXTS.exitRequested, 'an exit requested');
				const y = await bumpPair(s, kind);
				writeLocalLockRow(y, y.G);
				await refused(y, y.G, BUMP_TEXTS.lockOnDisk, 'our local on disk');
				if (kind === 'plain') {
					const z = await bumpPair(s, kind);
					plantSimpleClose(z, z.G);
					await refused(z, z.G, BUMP_TEXTS.closeStarted, 'a simple close');
				}
			});

			it("C8. a mempool-only close of the parent, which check 7 lets through, refuses closeStarted at check 8 (section 4.2 check 8, the contract's C10 second case)", async () => {
				const x = await bumpPair(s, kind);
				const close = bitcoin.Transaction.fromBuffer(exitOn(x, x.K, x.parent));
				await closeAt(x, [x.G], close, 0, PAIR_HEIGHT + 7);
				expect(
					refusalKindOf(x.p.managers[x.G], x.p.id),
					'fixture: check 7 lets it through'
				).to.equal(undefined);
				await refused(x, x.G, BUMP_TEXTS.closeStarted, 'a mempool-only close');
			});

			it('C9 and C10. our recorded cancel refuses cancelled; a verdict held refuses conflicted, in memory and from its row after a restart (section 4.2 checks 9 and 10)', async () => {
				const x = await bumpPair(s, kind);
				await cancelled(x, x.G, { feeratePerKw: 1000 });
				await refused(x, x.G, BUMP_TEXTS.cancelled, 'our cancel');
				const y = await bumpPair(s, kind);
				y.p.link.drop((m): boolean => m.name === 'custom:64');
				verdictOn(y, y.G, conflictTx(y).getId(), inputsOf(y, y.G)[0]);
				await settleLong(y.p);
				await refused(y, y.G, BUMP_TEXTS.conflicted, 'in memory');
				await y.p.restart(y.G);
				await settleLong(y.p);
				await refused(y, y.G, BUMP_TEXTS.conflicted, 'its row');
			});
		});

	describe('plain parent (to-asset)', () => {
		it('C15. two refusals at once answer the earlier check: noMember before noReleased, notPayer before lockOnDisk, lockOnDisk before cancelled, closeStarted (check 8) before cancelled, cancelled before conflicted (section 4.2, the order)', async () => {
			const x = await bumpPair(s, 'plain');
			const dual = x.p.dualFunding[x.G] as unknown as Record<string, unknown>;
			const member = dual.signConversionBump;
			delete dual.signConversionBump;
			const other = 'ee'.repeat(32);
			expect(
				await bumpOn(
					{ p: { ...x.p, id: other, channelId: Buffer.from(other, 'hex') } },
					x.G
				),
				'noMember and noReleased'
			).to.deep.equal({ error: BUMP_TEXTS.noMember });
			dual.signConversionBump = member;
			writeLocalLockRow(x, x.K);
			await refused(x, x.K, BUMP_TEXTS.notPayer, 'notPayer and lockOnDisk');
			const y = await bumpPair(s, 'plain');
			await cancelled(y, y.G, { feeratePerKw: 1000 });
			const close = bitcoin.Transaction.fromBuffer(exitOn(y, y.K, y.parent));
			await closeAt(y, [y.G], close, 0, PAIR_HEIGHT + 7);
			await refused(
				y,
				y.G,
				BUMP_TEXTS.closeStarted,
				'closeStarted and cancelled'
			);
			const z = await bumpPair(s, 'plain');
			await cancelled(z, z.G, { feeratePerKw: 1000 });
			z.p.link.drop((m): boolean => m.name === 'custom:64');
			verdictOn(z, z.G, conflictTx(z).getId(), inputsOf(z, z.G)[0]);
			await settleLong(z.p);
			await refused(z, z.G, BUMP_TEXTS.cancelled, 'cancelled and conflicted');
			writeLocalLockRow(z, z.G);
			await refused(z, z.G, BUMP_TEXTS.lockOnDisk, 'lockOnDisk and cancelled');
		});

		it("C16. a library target of 300,000 sat/kw reaches the host as 250,000 (section 4.2 check 11, the cancel's cap)", async () => {
			const x = await bumpPair(s, 'plain');
			x.p.hosts[x.G].signBump = (ctx: IConversionBumpContext): never => {
				throw new Error('The stub host declines at ' + ctx.feeratePerKw);
			};
			expect(await bumpOn(x, x.G, { feeratePerKw: 300_000 })).to.deep.equal({
				error: BUMP_TEXTS.hostFailed + 'The stub host declines at 250000'
			});
			expect(
				bumpCallsOf(x, x.G).map((c): number => c.feeratePerKw)
			).to.deep.equal([250_000]);
			expect(
				await bumpOn(x, x.G, { feeratePerKw: 5000.5 }),
				'a fractional rate rounds up'
			).to.deep.equal({
				error: BUMP_TEXTS.hostFailed + 'The stub host declines at 5001'
			});
		});

		it('C17. with no option the estimate is the target; with no estimate the bump refuses noFeerate and asks nothing; an option that is not a positive finite number is no target (section 4.2 check 11)', async () => {
			const x = await bumpPair(s, 'plain');
			x.p.feerateEstimates[x.G] = async (): Promise<undefined> => undefined;
			await refused(x, x.G, BUMP_TEXTS.noFeerate, 'no estimate', {});
			for (const feeratePerKw of [NaN, Infinity, 0, -1])
				await refused(x, x.G, BUMP_TEXTS.noFeerate, String(feeratePerKw), {
					feeratePerKw
				});
			x.p.feerateEstimates[x.G] = async (): Promise<number> => 5000;
			const out = await bumpOn(x, x.G, {});
			expect(out.error, 'the estimate goes').to.equal(undefined);
			expect(
				bumpCallsOf(x, x.G).map((c): number => c.feeratePerKw)
			).to.deep.equal([5000]);
		});
	});
});
