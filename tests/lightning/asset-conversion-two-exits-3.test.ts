/**
 * #2151 Step 4c2, 11.3: the force close from either branch (section 2).
 * C1 to C3b, on the three pairs at both roles unless a case says otherwise.
 */
import { expect } from 'chai';
import sinon from 'sinon';
import * as bitcoin from 'bitcoinjs-lib';
import { scratch } from './helpers/channel-type-pairs';
import {
	attemptRowCount,
	conversionQuiet
} from './helpers/conversion-attempts';
import { abandoned } from './helpers/conversion-managers';
import { conversionRowCount } from './helpers/conversion-signing';
import {
	FUNDING_TEXTS as F,
	kindsOf,
	releasedEntry,
	THREE_PAIRS
} from './helpers/conversion-funding';
import {
	authorityOf,
	candidateConfirmed,
	EXIT_TEXTS as X,
	exitBroadcasts,
	exitOn,
	forceExit,
	nothingObserved,
	parentOutpoint,
	plantR5,
	recordedBranch,
	releasedPair,
	report,
	SCRIPT,
	settleLong,
	spent,
	type IExitPair
} from './helpers/conversion-two-exits';
import { PAIR_HEIGHT } from './helpers/conversion-managers';

/** The final transport's failure hook of side i (FOT's protocol failure calls it). */
const failHook = (x: IExitPair, i: 0 | 1, reason: string): void =>
	(
		x.p.managers[i] as unknown as {
			finalTransport: {
				fail(peer: string, id: Buffer, reason: string): void;
			};
		}
	).finalTransport.fail(x.p.nodeIds[1 - i], x.p.channelId, reason);

/** The asset splice transport's `close` option of side i (the watchdog's caller). */
const spliceCloseHook = (x: IExitPair, i: 0 | 1): ((id: string) => void) => {
	const splice = (x.p.managers[i] as unknown as { assetSplice?: object })
		.assetSplice;
	expect(splice, 'an asset splice transport').to.not.equal(undefined);
	const hooks = Object.values(splice!).find(
		(v) =>
			v &&
			typeof v === 'object' &&
			typeof (v as { close?: unknown }).close === 'function'
	) as { close(id: string): void };
	return (id: string): void => hooks.close(id);
};

describe('Asset conversion two exits 3: the force close (#2151 Step 4c2, 11.3)', function () {
	this.timeout(180000);
	const s = scratch('conversion-two-exits-3-');
	after(() => s.release());
	afterEach(() => sinon.restore());

	for (const pair of THREE_PAIRS)
		it(`C1 (${pair.label}). forceClose with the candidate confirmed: ok, the broadcast spends the candidate's funding, the released entry and quiet stay, nothing is withdrawn, dropped or told`, async () => {
			const x = await releasedPair(s, pair.kind, pair.options);
			for (const i of [x.G, x.K]) {
				const rows = [
					attemptRowCount(x.p.stores[i], x.p.id),
					conversionRowCount(x.p.stores[i], x.p.id)
				];
				const told = abandoned(x.p, i).length;
				const mark = x.p.broadcasts[i].length;
				candidateConfirmed(x, i);
				expect(forceExit(x, i), 'side ' + i).to.deep.equal({
					ok: true,
					branch: 'candidate'
				});
				await settleLong(x.p);
				expect(exitBroadcasts(x, i, mark)).to.deep.equal(['candidate']);
				expect(releasedEntry(x.p.managers[i], x.p.id), 'released entry ' + i).to
					.not.be.undefined;
				expect(conversionQuiet(x.p.managers[i], x.p.id), 'quiet ' + i).to.equal(
					true
				);
				expect([
					attemptRowCount(x.p.stores[i], x.p.id),
					conversionRowCount(x.p.stores[i], x.p.id)
				]).to.deep.equal(rows);
				expect(kindsOf(x.p, i)).to.not.include('conversion-dropped');
				expect(abandoned(x.p, i).length, 'no abandonConversion').to.equal(told);
			}
		});

	for (const pair of THREE_PAIRS)
		it(`DRS1 (${pair.label}). a confirmed candidate, then a stale mempool close of the parent: forceClose takes the candidate exit, since a confirmed candidate wins over a mempool-only close of the parent (the Invariant, 2.1, diff review S1)`, async () => {
			const x = await releasedPair(s, pair.kind, pair.options);
			const i = x.G;
			candidateConfirmed(x, i);
			const peer = bitcoin.Transaction.fromBuffer(exitOn(x, x.K, x.parent));
			spent(x, i, peer, 0, parentOutpoint(x));
			expect(forceExit(x, i)).to.deep.equal({ ok: true, branch: 'candidate' });
			expect(recordedBranch(x, i)).to.equal('candidate');
		});

	describe('C2. the two close hooks (2.1, S8, V2-N5)', () => {
		for (const pair of THREE_PAIRS)
			it(`C2 (${pair.label}). the failure hook with the candidate confirmed broadcasts the candidate exit, as forceClose would, and still reports the failure`, async () => {
				const x = await releasedPair(s, pair.kind, pair.options);
				for (const i of [x.G, x.K]) {
					candidateConfirmed(x, i);
					const mark = x.p.broadcasts[i].length;
					failHook(x, i, 'final protocol failure');
					await x.p.settle();
					expect(exitBroadcasts(x, i, mark), 'side ' + i).to.deep.equal([
						'candidate'
					]);
					expect(
						x.p.stores[i]
							.loadFinalDaemonOpening(x.p.id)
							?.exitToBroadcast?.equals(exitOn(x, i, x.cand)),
						'the same exit'
					).to.equal(true);
					expect(x.p.errors[i]).to.include('final protocol failure');
				}
			});

		for (const pair of THREE_PAIRS)
			it(`C2 (${pair.label}). a failure hook with nothing observed and no exit recorded reports F.unobservedClose through error and broadcasts nothing; a later forceClose succeeds once a watch reports (S8)`, async () => {
				const x = await releasedPair(s, pair.kind, pair.options);
				for (const i of [x.G, x.K]) {
					nothingObserved(x, i);
					const mark = x.p.broadcasts[i].length;
					const errors = x.p.errors[i].length;
					failHook(x, i, 'final protocol failure');
					await x.p.settle();
					expect(x.p.errors[i].slice(errors), 'reported ' + i).to.include(
						X.unobservedClose
					);
					expect(x.p.broadcasts[i].length, 'nothing broadcast').to.equal(mark);
					expect(recordedBranch(x, i)).to.equal('none');
					candidateConfirmed(x, i);
					expect(forceExit(x, i)).to.deep.equal({
						ok: true,
						branch: 'candidate'
					});
				}
			});

		for (const [label, exitSide] of [
			['the giver closes, the taker refuses', 'giver'],
			['the taker closes, the giver refuses', 'taker']
		] as const)
			it(`C2 (asset, ${label}). the asset splice close hook gives the candidate exit with the candidate confirmed, and with nothing observed reports F.unobservedClose and broadcasts nothing (V2-N5)`, async () => {
				const x = await releasedPair(s, 'asset');
				const closer = exitSide === 'giver' ? x.G : x.K;
				const refuser = (1 - closer) as 0 | 1;
				candidateConfirmed(x, closer);
				let mark = x.p.broadcasts[closer].length;
				spliceCloseHook(x, closer)(x.p.id);
				await x.p.settle();
				expect(exitBroadcasts(x, closer, mark), 'closer').to.deep.equal([
					'candidate'
				]);
				nothingObserved(x, refuser);
				mark = x.p.broadcasts[refuser].length;
				const errors = x.p.errors[refuser].length;
				spliceCloseHook(x, refuser)(x.p.id);
				await x.p.settle();
				expect(x.p.errors[refuser].slice(errors), 'refused').to.include(
					X.unobservedClose
				);
				expect(x.p.broadcasts[refuser].length).to.equal(mark);
				candidateConfirmed(x, refuser);
				expect(forceExit(x, refuser)).to.deep.equal({
					ok: true,
					branch: 'candidate'
				});
			});
	});

	for (const pair of THREE_PAIRS)
		it(`C3 (${pair.label}). an unreadable entry's force close is refused with F.unreadableClose and requests nothing; initiateShutdown is still refused with T.releasedClose`, async () => {
			const x = await releasedPair(s, pair.kind, pair.options);
			plantR5(x, x.G);
			x.p.crash(x.G);
			await x.p.reconnect();
			const mark = x.p.broadcasts[x.G].length;
			expect(forceExit(x, x.G)).to.deep.equal({
				ok: false,
				error: X.unreadableClose
			});
			expect(authorityOf(x.p.stores[x.G]).exitRequest(x.p.id)).to.not.be.ok;
			expect(x.p.broadcasts[x.G].length).to.equal(mark);
			for (const i of [x.G, x.K])
				expect(
					x.p.managers[i].initiateShutdown(x.p.channelId, SCRIPT),
					'shutdown ' + i
				).to.deep.include({ ok: false, error: F.releasedClose });
		});

	for (const pair of THREE_PAIRS)
		it(`N4 (${pair.label}). a first-use read that throws reads as unreadable: the force close is refused with F.unreadableClose and requests nothing (2.3, diff review N4)`, async () => {
			const x = await releasedPair(s, pair.kind, pair.options);
			const i = x.G;
			const sequence = attemptRowCount(x.p.stores[i], x.p.id);
			// The sweep leaves the channel to its first use (8.4).
			x.p.crash(i, {
				afterCrash: () => {
					const store = x.p.stores[i] as unknown as {
						withdrawOpenConversionAttempts(reason: string): unknown;
					};
					const list = store.withdrawOpenConversionAttempts;
					store.withdrawOpenConversionAttempts = (): unknown => {
						store.withdrawOpenConversionAttempts = list;
						return [{ channelId: x.p.id, sequence, unreadable: true }];
					};
				}
			});
			const mark = x.p.broadcasts[i].length;
			// forceClose reads the session first; the first-use read's own read throws.
			const session = sinon
				.stub(x.p.stores[i], 'loadFinalOpeningSession')
				.callThrough();
			session.onCall(1).throws(new Error('first-use read failed'));
			expect(forceExit(x, i)).to.deep.equal({
				ok: false,
				error: X.unreadableClose
			});
			expect(
				session.exceptions.filter(Boolean),
				'the read threw'
			).to.have.length(1);
			expect(authorityOf(x.p.stores[i]).exitRequest(x.p.id)).to.not.be.ok;
			expect(x.p.broadcasts[i].length).to.equal(mark);
		});

	describe('C3b. the startup rebroadcast after a force close (2.4, N6)', () => {
		/** Side i's restart: what restoreFinalOpeningBroadcasts sends of the candidate and the two exits. */
		const restartBroadcasts = (x: IExitPair, i: 0 | 1): string[] => {
			const names = new Map<string, string>([
				[x.cand, 'candidate'],
				[
					bitcoin.Transaction.fromBuffer(exitOn(x, i, x.parent)).getId(),
					'parent exit'
				],
				[
					bitcoin.Transaction.fromBuffer(exitOn(x, i, x.cand)).getId(),
					'candidate exit'
				]
			]);
			x.p.crash(i);
			const mark = x.p.broadcasts[i].length;
			x.p.managers[i].restoreFinalOpeningBroadcasts();
			return x.p.broadcasts[i]
				.slice(mark)
				.map((raw) => names.get(bitcoin.Transaction.fromBuffer(raw).getId()))
				.filter((n): n is string => n !== undefined);
		};

		for (const pair of THREE_PAIRS)
			for (const onParent of ['giver', 'taker'] as const)
				it(`C3b (${pair.label}, the ${onParent} on the parent). a restart after a close on the parent rebroadcasts the parent exit and not the funded candidate; after a close on the candidate, both, the candidate first`, async () => {
					const x = await releasedPair(s, pair.kind, pair.options);
					const P = onParent === 'giver' ? x.G : x.K;
					const C = (1 - P) as 0 | 1;
					report(x, P, x.parent, PAIR_HEIGHT - 10);
					expect(forceExit(x, P)).to.deep.equal({ ok: true, branch: 'parent' });
					candidateConfirmed(x, C);
					expect(forceExit(x, C)).to.deep.equal({
						ok: true,
						branch: 'candidate'
					});
					expect(restartBroadcasts(x, P), 'parent close').to.deep.equal([
						'parent exit'
					]);
					expect(restartBroadcasts(x, C), 'candidate close').to.deep.equal([
						'candidate',
						'candidate exit'
					]);
				});
	});
});
