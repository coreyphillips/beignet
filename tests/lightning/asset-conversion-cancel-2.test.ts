/**
 * #2151 Step 6c1, contract section 13 C1 and C3 to C12, and X1: the
 * cancel's refusals (section 3 step 1, v1.1 items 6 and 11) and the close
 * text (section 8). Each refusal is asserted by its text, with nothing
 * written, broadcast or asked of the host, and each case runs on both
 * pairs: the plain parent (a conversion to an asset) and the asset parent
 * (to bitcoin). C2 has no engine site (NIT-7): it is the CLI's L2.
 */
import { expect } from 'chai';
import sinon from 'sinon';
import { scratch } from './helpers/channel-type-pairs';
import { PAIR_HEIGHT, STUB_COIN } from './helpers/conversion-managers';
import {
	adoptBoth,
	convertAgain,
	DIRECTION,
	lockRun,
	lockRunOf,
	PAIRS,
	plantClose,
	startAgain
} from './helpers/conversion-lock';
import { revertBoth, revertSide } from './helpers/conversion-revert';
import {
	eventOf,
	fundingPair,
	giverSide,
	internalHash,
	kindsOf,
	plant
} from './helpers/conversion-funding';
import {
	report,
	SCRIPT,
	settleLong,
	type IExitPair
} from './helpers/conversion-two-exits';
import {
	conflictOptions,
	conflictTx,
	factsOf,
	inputsOf,
	plantSimpleClose,
	verdictOn,
	writeLocalLockRow,
	type IConflictPair
} from './helpers/conversion-conflict';
import {
	CANCEL_BASE_TEXTS,
	CANCEL_TEXTS,
	CancelPort,
	cancelCallsOf,
	cancelOn,
	cancelPair,
	cancelRows,
	cancelled,
	castsOf,
	held,
	refusalKindOf,
	type ICancelPair
} from './helpers/conversion-cancel';

/** Side i's cancel is refused with `text`; nothing is written, broadcast or asked. */
async function refused(
	x: ICancelPair,
	i: 0 | 1,
	text: string,
	what: string
): Promise<void> {
	const rows = cancelRows(x, i).length;
	const calls = cancelCallsOf(x, i).length;
	const casts = x.p.broadcasts[i].length;
	const out = await cancelOn(x, i);
	expect(out, what).to.deep.equal({ error: text });
	await settleLong(x.p);
	expect(cancelRows(x, i).length, what + ': no row').to.equal(rows);
	expect(cancelCallsOf(x, i).length, what + ': no host call').to.equal(calls);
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

describe('Asset conversion cancel 2 (#2151 Step 6c1, C and X1: the refusals and the close text)', function () {
	this.timeout(150000);
	const s = scratch('conversion-cancel-2-');
	after(() => s.release());
	afterEach(() => sinon.restore());

	for (const kind of PAIRS)
		describe(`${kind} parent (${DIRECTION[kind]})`, () => {
			it('C1. a manager whose host lacks the conversion members refuses with notOffered (section 3 check 1)', async () => {
				const x = await cancelPair(s, kind);
				x.p.crash(x.G, { conversion: false });
				await x.p.reconnect();
				await settleLong(x.p);
				await refused(x, x.G, CANCEL_TEXTS.notOffered, 'no complete host');
			});

			it('C3. an unknown channel, a channel never released, an adopted conversion and one adopted after a reverted one answer noReleased; a reverted one "Asset conversion was reverted" (section 3 check 3)', async () => {
				const x = await cancelPair(s, kind);
				const other = 'ee'.repeat(32);
				const unknown = {
					p: { ...x.p, id: other, channelId: Buffer.from(other, 'hex') }
				};
				expect(
					await cancelOn(unknown, x.G),
					'an unknown channel'
				).to.deep.equal({ error: CANCEL_TEXTS.noReleased });
				const ports: IConflictPair['ports'] = [
					new CancelPort(),
					new CancelPort()
				];
				const fresh = await fundingPair(
					s,
					kind,
					conflictOptions(ports, [undefined, undefined], {})
				);
				expect(
					await cancelOn({ p: fresh }, giverSide(fresh)),
					'a channel never released'
				).to.deep.equal({ error: CANCEL_TEXTS.noReleased });
				expect(await revertSide(x, x.G), 'the giver reverts').to.equal('ok');
				await settleLong(x.p);
				await refused(x, x.G, CANCEL_TEXTS.reverted, 'reverted');
				const y = await cancelPair(s, kind);
				const r = await lockRunOf(y.p);
				await adoptBoth(r);
				for (const i of [y.G, y.K])
					await refused(
						y,
						i,
						CANCEL_TEXTS.noReleased,
						'side ' + i + ', adopted'
					);
				// A conversion reverted, then a later one adopted: the latest is
				// not the reverted one, so noReleased (the diff review's P2,
				// SHOULD-1).
				const z = await lockRun(s, kind);
				await revertBoth(z);
				try {
					const { r2 } = await convertAgain(z, 'cancel-2-c3-' + kind);
					await adoptBoth(r2);
				} finally {
					STUB_COIN.salt = '';
				}
				for (const i of [z.G, z.K])
					expect(
						await cancelOn(z, i),
						'side ' + i + ', reverted then a later one adopted'
					).to.deep.equal({ error: CANCEL_TEXTS.noReleased });
				// A later attempt dropped before its release: the latest released
				// conversion is still the reverted one.
				const w = await cancelPair(s, kind);
				await revertBoth(w);
				w.p.hosts[w.G].fundingSigner = 'decline';
				try {
					const later = await startAgain(w.p, 'cancel-2-c3-dropped-' + kind);
					expect(later.kinds[w.G], 'fixture: dropped').to.include(
						'conversion-dropped'
					);
				} finally {
					STUB_COIN.salt = '';
				}
				for (const i of [w.G, w.K])
					expect(
						await cancelOn(w, i),
						'side ' + i + ', reverted then a later attempt dropped'
					).to.deep.equal({ error: CANCEL_TEXTS.reverted });
			});

			it("C4. a released entry whose scope does not read refuses with ACT's unreadable text, passed through (section 3 check 4)", async () => {
				const x = await cancelPair(s, kind);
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
					CANCEL_TEXTS.unreadable + CANCEL_BASE_TEXTS.invalidExits,
					'unreadable'
				);
			});

			it('C3c. a read of the latest conversion that throws answers noReleased, never the raw error (section 3 check 3, mutant s1-catch)', async () => {
				const x = await cancelPair(s, kind);
				await revertBoth(x);
				sinon
					.stub(
						x.p.stores[x.G] as unknown as Record<string, () => unknown>,
						'latestConversionReverted'
					)
					.throws(new Error('disk I/O error'));
				await refused(x, x.G, CANCEL_TEXTS.noReleased, 'a read that throws');
			});

			it("C4b. a read of the conversion's exits that fails, or finds none, refuses unreadable before the host is asked, never a guessed direction (section 1, the diff review's NOTE-5)", async () => {
				const x = await cancelPair(s, kind);
				const exits = sinon
					.stub(
						x.p.stores[x.G] as unknown as Record<string, () => unknown>,
						'finalConversion'
					)
					.returns(null);
				await refused(
					x,
					x.G,
					CANCEL_TEXTS.unreadable + CANCEL_BASE_TEXTS.invalidExits,
					'none found'
				);
				exits.throws(new Error('disk I/O error'));
				await refused(
					x,
					x.G,
					CANCEL_TEXTS.unreadable + 'disk I/O error',
					'a read that throws'
				);
			});

			it('C5. a side with no reserved input refuses with noInput: the taker of the one-coin layout (section 3 check 5)', async () => {
				const x = await cancelPair(s, kind);
				expect(factsOf(x, x.K).localInputs, 'fixture').to.deep.equal([]);
				await refused(x, x.K, CANCEL_TEXTS.noInput, 'the taker');
			});

			it("C6. each of check 6's kinds refuses in the cancel's words: a sighting at a height, a confirmed close, an exit requested, our local on disk, and (plain) a simple close started (section 3 check 6, v1.1 item 6)", async () => {
				const x = await cancelPair(s, kind);
				report(x, x.G, x.cand, PAIR_HEIGHT + 1, false);
				await settleLong(x.p);
				await refused(x, x.G, CANCEL_TEXTS.inBlock, 'a sighting at a height');
				unsee(x, x.G);
				plantClose(x, x.G, x.parent + ':' + x.parentIndex);
				await refused(x, x.G, CANCEL_TEXTS.closedChannel, 'a confirmed close');
				unplantClose(x, x.G);
				x.p.stores[x.G].requestFinalOpeningExit(x.p.id, internalHash(x.parent));
				await refused(x, x.G, CANCEL_TEXTS.exitRequested, 'an exit requested');
				const y = await cancelPair(s, kind);
				writeLocalLockRow(y, y.G);
				await refused(y, y.G, CANCEL_TEXTS.lockOnDisk, 'our local on disk');
				if (kind === 'plain') {
					const z = await cancelPair(s, kind);
					plantSimpleClose(z, z.G);
					await refused(z, z.G, CANCEL_TEXTS.closeStarted, 'a simple close');
				}
			});

			it('C7. a recorded cancel is answered again, after check 6: with the candidate since seen at a height the repeat answers inBlock (section 3 check 7)', async () => {
				const x = await cancelPair(s, kind);
				const first = await cancelled(x, x.G);
				const again = await cancelOn(x, x.G);
				expect(again, 'the repeat').to.deep.equal({
					result: { ...first, repeated: true }
				});
				expect(cancelCallsOf(x, x.G), 'the host asked once').to.have.length(1);
				report(x, x.G, x.cand, PAIR_HEIGHT + 1, false);
				await settleLong(x.p);
				const casts = castsOf(x, x.G, first.cancelTxid);
				expect(await cancelOn(x, x.G), 'a lost cancel').to.deep.equal({
					error: CANCEL_TEXTS.inBlock
				});
				expect(
					castsOf(x, x.G, first.cancelTxid),
					'not broadcast again'
				).to.equal(casts);
			});

			it('C8. a manager with no chain port refuses with noChain (section 3 check 8)', async () => {
				const x = await cancelPair(s, kind, {}, { ports: ['none', 'none'] });
				await refused(x, x.G, CANCEL_TEXTS.noChain, 'no port');
			});

			it('C9. no feerate option and no estimate refuses with noFeerate; the option alone goes (section 3 check 9, v1.1 item 24)', async () => {
				const x = await cancelPair(s, kind);
				x.p.feerateEstimates[x.G] = async (): Promise<undefined> => undefined;
				await refused(x, x.G, CANCEL_TEXTS.noFeerate, 'no estimate');
				const out = await cancelOn(x, x.G, { feeratePerKw: 1000 });
				expect(out.error, 'the option alone').to.equal(undefined);
			});

			it('C10. two refusals at once answer the earlier check: noInput before lockOnDisk, lockOnDisk before conflicted, noChain before noFeerate (section 3 step 1)', async () => {
				const x = await cancelPair(s, kind);
				writeLocalLockRow(x, x.K);
				await refused(x, x.K, CANCEL_TEXTS.noInput, 'noInput and lockOnDisk');
				const y = await cancelPair(s, kind);
				y.p.link.drop((m): boolean => m.name === 'custom:64');
				verdictOn(y, y.G, conflictTx(y).getId(), inputsOf(y, y.G)[0]);
				await settleLong(y.p);
				writeLocalLockRow(y, y.G);
				await refused(
					y,
					y.G,
					CANCEL_TEXTS.lockOnDisk,
					'lockOnDisk and conflicted'
				);
				const z = await cancelPair(s, kind, {}, { ports: ['none', 'none'] });
				z.p.feerateEstimates[z.G] = async (): Promise<undefined> => undefined;
				await refused(z, z.G, CANCEL_TEXTS.noChain, 'noChain and noFeerate');
			});

			it("C11. revertRefusal answers each kind with 6a's text unchanged, and an unexpected throw is other, which the cancel answers as unreadable (v1.1 item 6)", async () => {
				const x = await cancelPair(s, kind);
				const m = x.p.managers[x.G];
				expect(refusalKindOf(m, x.p.id), 'none').to.equal(undefined);
				report(x, x.G, x.cand, PAIR_HEIGHT + 1, false);
				await settleLong(x.p);
				expect(refusalKindOf(m, x.p.id), 'inBlock').to.deep.equal({
					kind: 'inBlock',
					text: CANCEL_BASE_TEXTS.revertInBlock
				});
				unsee(x, x.G);
				plantClose(x, x.G, x.parent + ':' + x.parentIndex);
				expect(refusalKindOf(m, x.p.id), 'closed').to.deep.equal({
					kind: 'closed',
					text: CANCEL_BASE_TEXTS.revertClosed
				});
				unplantClose(x, x.G);
				const checks = m as unknown as { revertChecks?: unknown };
				expect(
					checks.revertChecks,
					'not implemented: ChannelManager.revertChecks'
				).to.be.a('function');
				sinon
					.stub(checks as { revertChecks: () => unknown }, 'revertChecks')
					.throws(new Error('disk I/O error'));
				expect(refusalKindOf(m, x.p.id), 'other').to.deep.equal({
					kind: 'other',
					text: 'disk I/O error'
				});
				await refused(
					x,
					x.G,
					CANCEL_TEXTS.unreadable + 'disk I/O error',
					'other'
				);
				sinon.restore();
				x.p.stores[x.G].requestFinalOpeningExit(x.p.id, internalHash(x.parent));
				expect(refusalKindOf(m, x.p.id), 'exit').to.deep.equal({
					kind: 'exit',
					text: CANCEL_BASE_TEXTS.revertExit
				});
				const y = await cancelPair(s, kind);
				writeLocalLockRow(y, y.G);
				expect(refusalKindOf(y.p.managers[y.G], y.p.id), 'lock').to.deep.equal({
					kind: 'lock',
					text: CANCEL_BASE_TEXTS.revertLocked
				});
				if (kind === 'plain') {
					plantSimpleClose(y, y.K);
					expect(
						refusalKindOf(y.p.managers[y.K], y.p.id),
						'closing'
					).to.deep.equal({
						kind: 'closing',
						text: CANCEL_BASE_TEXTS.revertClosing
					});
				}
			});

			it('C12. a verdict held refuses with conflicted, in memory and read back from its row after a restart (section 3 check 6b, v1.1 item 11)', async () => {
				const x = await cancelPair(s, kind);
				x.p.link.drop((m): boolean => m.name === 'custom:64');
				verdictOn(x, x.G, conflictTx(x).getId(), inputsOf(x, x.G)[0]);
				await settleLong(x.p);
				await refused(x, x.G, CANCEL_TEXTS.conflicted, 'in memory');
				await x.p.restart(x.G);
				await settleLong(x.p);
				await refused(x, x.G, CANCEL_TEXTS.conflicted, 'its row');
			});

			// The 6c1 code worker's pins of the mutation check's survivors.

			it('C8b. a port with no fetch does not stop a cancel that adds no input: it records (mutant h-added-guard)', async () => {
				const x = await cancelPair(s, kind, {}, { ports: ['plain', 'plain'] });
				const r = await cancelled(x, x.G);
				expect(r.repeated, 'it records').to.equal(false);
				expect(cancelRows(x, x.G), 'one row').to.have.length(1);
			});

			it('C9b. a feeratePerKw that is not a positive finite number (NaN, Infinity, 0 or -1) refuses with noFeerate and asks no host (mutants c9-finite and c9-positive)', async () => {
				const x = await cancelPair(s, kind);
				for (const feeratePerKw of [NaN, Infinity, 0, -1]) {
					const out = await cancelOn(x, x.G, { feeratePerKw });
					expect(out, String(feeratePerKw)).to.deep.equal({
						error: CANCEL_TEXTS.noFeerate
					});
				}
				await settleLong(x.p);
				expect(cancelCallsOf(x, x.G), 'no host call').to.deep.equal([]);
				expect(cancelRows(x, x.G), 'no row').to.deep.equal([]);
			});

			it('C9c. the candidate seen at a height while the estimate is out: the checks run again after it and refuse inBlock, and no host is asked (v1.1 item 18, mutant c9-rechecks)', async () => {
				const x = await cancelPair(s, kind);
				const estimate = held<number | undefined>();
				x.p.feerateEstimates[x.G] = (): Promise<number | undefined> =>
					estimate.promise;
				const out = cancelOn(x, x.G);
				await settleLong(x.p);
				report(x, x.G, x.cand, PAIR_HEIGHT + 1, false);
				await settleLong(x.p);
				estimate.resolve(1000);
				expect(await out, 'refused at the re-check').to.deep.equal({
					error: CANCEL_TEXTS.inBlock
				});
				expect(cancelCallsOf(x, x.G), 'no host call').to.deep.equal([]);
				expect(cancelRows(x, x.G), 'no row').to.deep.equal([]);
			});

			it('C12b. a verdict held in memory alone, its row unwritten, refuses with conflicted (v1.1 item 11, mutant acc-held-memory)', async () => {
				const x = await cancelPair(s, kind);
				x.p.link.drop((m): boolean => m.name === 'custom:64');
				// The verdict's write fails: the exchange keeps it in memory.
				sinon
					.stub(
						x.p.stores[x.G] as unknown as Record<string, () => boolean>,
						'recordConversionConflict'
					)
					.throws(new Error('disk I/O error'));
				verdictOn(x, x.G, conflictTx(x).getId(), inputsOf(x, x.G)[0]);
				await settleLong(x.p);
				expect(kindsOf(x.p, x.G), 'fixture: no verdict row').to.not.include(
					'conversion-conflict'
				);
				await refused(x, x.G, CANCEL_TEXTS.conflicted, 'in memory alone');
			});

			it('C12c. after a restart, before the reestablish re-forms the exchange, the verdict row alone refuses with conflicted (v1.1 item 11, mutant acc-held-row)', async () => {
				const x = await cancelPair(s, kind);
				x.p.link.drop((m): boolean => m.name === 'custom:64');
				verdictOn(x, x.G, conflictTx(x).getId(), inputsOf(x, x.G)[0]);
				await settleLong(x.p);
				expect(kindsOf(x.p, x.G), 'fixture: the verdict row').to.include(
					'conversion-conflict'
				);
				// No reestablish, so the restarted exchange holds nothing in
				// memory.
				x.p.link.drop((m): boolean => m.name === 'CHANNEL_REESTABLISH');
				await x.p.restart(x.G);
				await settleLong(x.p);
				await refused(x, x.G, CANCEL_TEXTS.conflicted, 'its row alone');
			});

			it('X1. initiateShutdown on a released channel answers the new close text on both sides (section 8)', async () => {
				const x = await cancelPair(s, kind);
				for (const i of [x.G, x.K]) {
					x.p.managers[i].setMonitorDestinationScript(SCRIPT);
					expect(
						x.p.managers[i].initiateShutdown(x.p.channelId, SCRIPT),
						'side ' + i
					).to.deep.include({
						ok: false,
						error: CANCEL_BASE_TEXTS.releasedClose
					});
				}
			});
		});
});
