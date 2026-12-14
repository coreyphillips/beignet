/**
 * #2151 E1b, contract B6 U2 (sections B2 to B4, with v1.1's N6 and v1.2's
 * R2): the listing's `conversion` status after the release's later rows
 * (adopted and held, stuck, parent-closed, reverted), with two conversions,
 * and after a restart and a restore (#2221).
 *
 * On a tree without the field every row reads `undefined`, so each case
 * fails on it. Expected values are literals or the engine's own rows.
 */
import { expect } from 'chai';
import sinon from 'sinon';
import * as bitcoin from 'bitcoinjs-lib';
import { isDeepStrictEqual } from 'util';
import { finalBranchReaders } from '../../src/lightning/storage/final-branch-readers';
import { scratch } from './helpers/channel-type-pairs';
import { attemptEvents } from './helpers/conversion-attempts';
import {
	agreeOnTerms,
	conversionPair,
	PAIR_HEIGHT,
	startConversion,
	STUB_COIN,
	track,
	type IConversionPair
} from './helpers/conversion-managers';
import { REF } from './helpers/conversion-funding';
import { cancelled, cancelPair } from './helpers/conversion-cancel';
import { factsOf, writeConflict } from './helpers/conversion-conflict';
import {
	adoptBoth,
	currentTypeOf,
	lockRun,
	startAgain
} from './helpers/conversion-lock';
import { digestOf, writeRevert } from './helpers/conversion-revert';
import {
	closeLadder,
	eWorld,
	stuckConflict,
	stuckVerdict
} from './helpers/conversion-stuck';
import {
	exitOn,
	settleLong,
	type IExitPair
} from './helpers/conversion-two-exits';
import {
	expectAsRestart,
	frameAtBuild,
	releasedFeed,
	restoreState,
	takeSource,
	type IStateRun
} from './helpers/conversion-restore';

type Status = Record<string, unknown>;

const RESTART = 'Asset conversion ended by a restart';

/** Side i's listed status of the pair's channel. */
function statusOf(p: IConversionPair, i: 0 | 1): Status | undefined {
	const rows = p.managers[i].finalOpeningInfo(p.channelId);
	expect(rows, 'side ' + i + ' lists the channel').to.have.length(1);
	return (rows[0] as unknown as { conversion?: Status }).conversion;
}

/** The fields the store's last attempt record of side i gives the status (B2, call 3). */
function recordFields(p: IConversionPair, i: 0 | 1): Status {
	const r = [...attemptEvents(p.stores[i], p.id)]
		.reverse()
		.find((e) => e.kind === 'conversion-attempt') as unknown as
		| Record<string, unknown>
		| undefined;
	expect(r, 'side ' + i + ' has a record').to.not.equal(undefined);
	return {
		attempt: r!.attempt,
		direction: r!.direction,
		giver: r!.giver,
		isInitiator: r!.isInitiator,
		agreementDigest: r!.agreement
	};
}

/** Side i's record fields and the candidate, as a released conversion's status carries them. */
const released = (x: IExitPair, i: 0 | 1, cand = x.cand): Status => ({
	...recordFields(x.p, i),
	candidateTxid: cand
});

/** Side i's verdict row on a non-shared input of its release. */
function verdict(x: IExitPair, i: 0 | 1): string {
	const f = factsOf(x, i);
	return writeConflict(x, i, {
		txid: 'c1'.repeat(32),
		inputIndex: [...f.localInputs, ...f.peerInputs].filter(
			(n) => n !== f.sharedIndex
		)[0],
		height: PAIR_HEIGHT + 5
	});
}

describe('Asset conversion status 2 (#2151 E1b, B6 U2: the later states, two conversions, restart and restore)', function () {
	this.timeout(120000);
	const s = scratch('conversion-status-2-');
	after(() => s.release());
	afterEach(() => {
		sinon.restore();
		STUB_COIN.salt = '';
	});

	it('adopted with held after a reconcile, the giver still funded; then stuck, still held, with the cancel txid the taker recorded (B3 step 3.1, N6)', async () => {
		const x = await eWorld(s, 'plain', {}, async (y): Promise<void> => {
			await cancelled(y, y.K);
		});
		const cancel = bitcoin.Transaction.fromHex(cancelTxOf(x, x.K)).getId();
		expect(statusOf(x.p, x.K), 'the taker adopted, held').to.deep.equal({
			state: 'adopted',
			...released(x, x.K),
			cancelTxid: cancel,
			held: true
		});
		expect(statusOf(x.p, x.G), 'the giver keeps its local').to.deep.equal({
			state: 'funded',
			...released(x, x.G)
		});
		stuckVerdict(x, x.K, stuckConflict(x, factsOf(x, x.G).localInputs[0]));
		await settleLong(x.p);
		expect(statusOf(x.p, x.K), 'stuck over adopted, still held').to.deep.equal({
			state: 'stuck',
			...released(x, x.K),
			cancelTxid: cancel,
			held: true
		});
	});

	it('adopted without a reconcile is not held (B3 step 3.1)', async () => {
		const r = await lockRun(s, 'plain');
		await adoptBoth(r);
		for (const i of [0, 1] as const)
			expect(statusOf(r.p, i), 'side ' + i).to.deep.equal({
				state: 'adopted',
				...released(r, i)
			});
	});

	it('R2: a verdict on a cancelled giver reads conflicted; after the parent close both read parent-closed, the giver with its cancel txid and never conflicted (N6)', async () => {
		const x = await cancelPair(s, 'plain');
		const cancel = await cancelled(x, x.G);
		expect(verdict(x, x.G), 'fixture: the verdict row').to.equal('ok: true');
		expect(statusOf(x.p, x.G), 'cancelled and conflicted').to.deep.equal({
			state: 'cancelled',
			...released(x, x.G),
			conflicted: true,
			cancelTxid: cancel.cancelTxid
		});
		const close = bitcoin.Transaction.fromBuffer(exitOn(x, x.K, x.parent));
		await closeLadder(x, close, PAIR_HEIGHT + 11, [1, 6]);
		expect(statusOf(x.p, x.G), 'the giver').to.deep.equal({
			state: 'parent-closed',
			...released(x, x.G),
			cancelTxid: cancel.cancelTxid
		});
		expect(statusOf(x.p, x.K), 'the taker').to.deep.equal({
			state: 'parent-closed',
			...released(x, x.K)
		});
	});

	it('reverted, with the cancel txid at the side that cancelled and without it at the other, never conflicted after a verdict (R2), then with revertedConfirmed and held (N6)', async () => {
		const x = await cancelPair(s, 'plain');
		const cancel = await cancelled(x, x.G);
		// R2: a verdict the revert follows is not shown.
		expect(verdict(x, x.K), 'fixture: the taker verdict').to.equal('ok: true');
		for (const i of [x.G, x.K])
			expect(writeRevert(x, i), 'fixture: side ' + i + ' reverts').to.equal(
				'ok'
			);
		expect(statusOf(x.p, x.G), 'reverted over cancelled').to.deep.equal({
			state: 'reverted',
			...released(x, x.G),
			cancelTxid: cancel.cancelTxid
		});
		expect(statusOf(x.p, x.K), 'no cancel').to.deep.equal({
			state: 'reverted',
			...released(x, x.K)
		});
		const residual = (
			finalBranchReaders(x.p.stores[x.K]) as unknown as {
				recordConversionRevertedConfirmed(
					id: string,
					digest: string,
					txid: string,
					height: number
				): boolean;
			}
		).recordConversionRevertedConfirmed(
			x.p.id,
			digestOf(x, x.K),
			x.cand,
			PAIR_HEIGHT + 20
		);
		expect(residual, 'fixture: the residual row').to.equal(true);
		expect(statusOf(x.p, x.K), 'the residual holds the channel').to.deep.equal({
			state: 'reverted',
			...released(x, x.K),
			revertedConfirmed: true,
			held: true
		});
	});

	it('two conversions: the status names the second, and the listed type is the first one adopted (B4)', async () => {
		const r = await lockRun(s, 'plain');
		await adoptBoth(r);
		const first = recordFields(r.p, 0).attempt;
		const later = await startAgain(r.p, ' E1b status second');
		expect(later.run.start.error, 'the second start').to.equal(undefined);
		await settleLong(r.p);
		for (const i of [0, 1] as const) {
			const status = statusOf(r.p, i);
			expect(status, 'side ' + i + ' has a status').to.not.equal(undefined);
			const second = recordFields(r.p, i);
			expect(second.attempt, 'side ' + i + ': a new attempt').to.not.equal(
				first
			);
			expect(status!.state, 'side ' + i).to.equal('funded');
			expect(status!.attempt, 'side ' + i + ': the second').to.equal(
				second.attempt
			);
			expect(status!.direction, 'to plain').to.equal('to-plain');
			expect(status!.candidateTxid, 'its own candidate').to.not.equal(r.cand);
			expect(currentTypeOf(r, i), 'the listed type').to.equal('asset');
		}
	});

	it('after a restart: a released giver stays released; an open record at a crash reads withdrawn with the restart reason (B4)', async () => {
		const x = await cancelPair(s, 'plain', {}, { shape: 'taker-held' });
		const giver = { state: 'released', ...released(x, x.G) };
		expect(statusOf(x.p, x.G), 'fixture: released').to.deep.equal(giver);
		await x.p.restart(x.G);
		await settleLong(x.p);
		expect(statusOf(x.p, x.G), 'kept').to.deep.equal(giver);

		const p = await conversionPair(s, 'plain');
		const side = p.opener;
		agreeOnTerms(p);
		p.link.hold('asset_splice:4');
		const t = track(
			startConversion(p.managers[0], p.channelId, { reference: REF })
		);
		await p.settle();
		await t.done;
		expect(statusOf(p, side)?.state, 'fixture: recorded and live').to.equal(
			'pending'
		);
		p.link.clearRules();
		p.link.held.splice(0);
		p.crash(side);
		await settleLong(p);
		expect(statusOf(p, side), 'the sweep withdrew it').to.deep.equal({
			state: 'withdrawn',
			...recordFields(p, side),
			reason: RESTART
		});
	});

	it('after a restore (#2221), as after a restart: the giver released before, both funded once the taker replays', async () => {
		const r = await restoreState('status-released-plain', async (sc, ev) => {
			const fh = frameAtBuild(() => sc.dir(), ev.built);
			const x = await cancelPair(
				sc,
				'plain',
				{ built: fh.built },
				{ shape: 'taker-held' }
			);
			x.p.link.clearRules();
			x.p.link.held.splice(0);
			const before = [statusOf(x.p, x.G), statusOf(x.p, x.K)];
			const snap = await takeSource(x.p, x.K, 'snapshot', sc.dir());
			return {
				p: x.p,
				roles: {
					[x.p.fundingTxid]: 'opening',
					[x.parent]: 'parent',
					[x.cand]: 'cand'
				},
				steps: [
					{ side: x.G, source: fh.frames[x.G]! },
					{ side: x.K, source: snap }
				],
				feed: releasedFeed(x),
				after: async (): Promise<Record<string, unknown>> => {
					await settleLong(x.p);
					const now = [statusOf(x.p, x.G), statusOf(x.p, x.K)];
					// Each run builds its own pair, so only facts free of its ids
					// are compared across the two runs.
					return {
						before: before.map((st) => st?.state),
						beforeReleased: isDeepStrictEqual(before[0], {
							state: 'released',
							...released(x, x.G)
						}),
						after: now.map((st) => st?.state),
						afterFunded: [x.G, x.K].map((i, k) =>
							isDeepStrictEqual(now[k], { state: 'funded', ...released(x, i) })
						)
					};
				}
			} satisfies IStateRun;
		});
		expectAsRestart(r, { types: ['plain', 'plain'] });
		expect(r.afterDiff, 'the restore reads as the restart').to.deep.equal([]);
		expect(r.restore.after, 'released before, funded after').to.deep.equal({
			before: ['released', 'funded'],
			beforeReleased: true,
			after: ['funded', 'funded'],
			afterFunded: [true, true]
		});
	});
});

/** The cancel side i recorded, hex, from its `conversion-cancelled` row. */
function cancelTxOf(x: IExitPair, i: 0 | 1): string {
	const readers = finalBranchReaders(x.p.stores[i]) as unknown as {
		conversionCancelled(
			id: string,
			digest: string
		): { transaction: string } | undefined;
	};
	const row = readers.conversionCancelled(x.p.id, digestOf(x, i));
	expect(row, 'fixture: side ' + i + ' recorded a cancel').to.not.equal(
		undefined
	);
	return row!.transaction;
}
