/**
 * #2151 Step 6a, contract section 9 V5 as amended by v1.1 items 12 and 14
 * (N4) and v1.2 item 1: our own candidate exit after a revert (risk 1),
 * outside v1.1 item 11's state (no `conversion-reverted-confirmed` on
 * disk). Each case runs on both pairs: the plain parent (a conversion to
 * an asset) and the asset parent (to bitcoin).
 *
 * - E1: never offered or chosen after the revert, also after a parent
 *   payment and a restart (SS 2937 feeding 5959 and 6035).
 * - E2 (v1.1 item 12, rewritten): an exit request's own commit fails after
 *   `storeConversionExit` stored the candidate's bytes, the channel
 *   reverts, and a later exit takes the parent, not the stored bytes.
 * - E3 (section 6, N4): the exit switch never moves a requested parent
 *   exit to the candidate when the reverted candidate is reported at a
 *   height, and that report clears no observed close.
 */
import { expect } from 'chai';
import sinon from 'sinon';
import * as bitcoin from 'bitcoinjs-lib';
import { scratch } from './helpers/channel-type-pairs';
import { internalHash } from './helpers/conversion-funding';
import { PAIR_HEIGHT } from './helpers/conversion-managers';
import {
	authorityOf,
	branchOf,
	closeOf,
	dropParent,
	exitBroadcasts,
	exitOn,
	forceExit,
	parentOutpoint,
	recordedBranch,
	releasedPair,
	report,
	settleLong,
	spent,
	storedExitBytes,
	type IExitPair
} from './helpers/conversion-two-exits';
import { DIRECTION, expectPayment, PAIRS } from './helpers/conversion-lock';
import { revertBoth, revertSide } from './helpers/conversion-revert';

/** The branches of side i's offered exits. */
const offered = (x: IExitPair, i: 0 | 1): string[] =>
	x.p.stores[i]
		.loadFinalFundingExits(x.p.id)
		.map((e): string => branchOf(x, e.exit));

/**
 * Make side i's next exit request fail at its own commit, after
 * `storeConversionExit` committed the chosen bytes in theirs and before
 * the device recorded anything (v1.1 item 12): the second wallet commit
 * of the request throws before its callback runs.
 */
function failRequestCommit(x: IExitPair, i: 0 | 1): void {
	type Update = (id: string, fn: (...a: unknown[]) => unknown) => unknown;
	const owner = x.p.stores[i] as unknown as { updateOpeningNonces: Update };
	const original = owner.updateOpeningNonces;
	let calls = 0;
	sinon.stub(owner, 'updateOpeningNonces').callsFake(function (
		this: unknown,
		id: string,
		fn: (...a: unknown[]) => unknown
	): unknown {
		if (++calls === 2) throw new Error('the request commit failed');
		return original.call(this, id, fn);
	});
}

describe('Asset conversion revert 6 (#2151 Step 6a, V5: our candidate exit)', function () {
	this.timeout(150000);
	const s = scratch('conversion-revert-6-');
	after(() => s.release());
	afterEach(() => sinon.restore());

	for (const kind of PAIRS)
		describe(`${kind} parent (${DIRECTION[kind]})`, () => {
			it('E1. our candidate exit is offered while released, and after the revert never offered or chosen, also after a parent payment and a restart (risk 1, SS 2937 and 5959)', async () => {
				const x = await releasedPair(s, kind);
				for (const i of [x.G, x.K])
					expect(
						offered(x, i),
						'side ' + i + ': offered while released'
					).to.have.members(['parent', 'candidate']);
				await revertBoth(x);
				for (const i of [x.G, x.K])
					expect(
						offered(x, i),
						'side ' + i + ': after the revert'
					).to.deep.equal(['parent']);
				await expectPayment(x, x.G, 'e1');
				for (const i of [x.G, x.K])
					expect(
						offered(x, i),
						'side ' + i + ': after a payment'
					).to.deep.equal(['parent']);
				await x.p.restart(x.G);
				x.p.managers[x.G].restoreFinalOpeningBroadcasts();
				report(x, x.G, x.parent, PAIR_HEIGHT, false);
				await settleLong(x.p);
				expect(offered(x, x.G), 'the giver after a restart').to.deep.equal([
					'parent'
				]);
				// The exit with no branch named, then the default force close.
				const unnamed = x.p.stores[x.K].requestFinalOpeningExit(x.p.id);
				expect(branchOf(x, unnamed), 'the unnamed exit').to.equal('parent');
				expect(forceExit(x, x.G), "the giver's force close").to.deep.include({
					ok: true,
					branch: 'parent'
				});
			});

			it('E2. an exit request that stored our candidate exit and failed at its own commit, then a revert: a later exit takes the parent, not the stored bytes (v1.1 item 12)', async () => {
				const x = await releasedPair(s, kind);
				const G = x.G;
				const candidateExit = exitOn(x, G, x.cand).toString('hex');
				failRequestCommit(x, G);
				let failed = 'ok';
				try {
					x.p.stores[G].requestFinalOpeningExit(x.p.id, internalHash(x.cand));
				} catch (e) {
					failed = (e as Error).message;
				}
				sinon.restore();
				expect(failed, 'the request failed at its commit').to.equal(
					'the request commit failed'
				);
				expect(
					storedExitBytes(x.p.stores[G], x.p.id),
					'the candidate exit is stored'
				).to.equal(candidateExit);
				expect(
					authorityOf(x.p.stores[G]).exitRequest(x.p.id),
					'the device recorded no request'
				).to.not.be.ok;
				expect(await revertSide(x, G), 'the giver reverts').to.equal('ok');
				expect(await revertSide(x, x.K), 'the taker reverts').to.equal('ok');
				await settleLong(x.p);
				const later = x.p.stores[G].requestFinalOpeningExit(x.p.id);
				expect(branchOf(x, later), 'the later exit').to.equal('parent');
				expect(later.toString('hex'), 'not the stored bytes').to.not.equal(
					candidateExit
				);
				expect(recordedBranch(x, G), 'the recorded exit').to.equal('parent');
			});

			it('E3. a requested parent exit never moves to the reverted candidate when it is reported at a height, and that report clears no observed close (section 6, N4)', async () => {
				const x = await releasedPair(s, kind);
				await revertBoth(x);
				const G = x.G;
				const K = x.K;
				x.p.stores[G].requestFinalOpeningExit(x.p.id, internalHash(x.parent));
				expect(recordedBranch(x, G), 'the parent exit requested').to.equal(
					'parent'
				);
				const mark = x.p.broadcasts[G].length;
				report(x, G, x.parent, PAIR_HEIGHT, false);
				report(x, G, x.cand, PAIR_HEIGHT + 3, false);
				await settleLong(x.p);
				expect(recordedBranch(x, G), 'no switch to the candidate').to.equal(
					'parent'
				);
				expect(
					exitBroadcasts(x, G, mark),
					'no candidate exit broadcast'
				).to.not.include('candidate');
				// N4: the taker's watcher saw the parent spent (its observation
				// and depth gone), and the close that spends it is recorded.
				dropParent(x, K);
				const close = bitcoin.Transaction.fromBuffer(exitOn(x, K, x.parent));
				spent(x, K, close, PAIR_HEIGHT + 2, parentOutpoint(x));
				await settleLong(x.p);
				expect(closeOf(x.p.managers[K], x.p.id)?.txid, 'the close').to.equal(
					close.getId()
				);
				report(x, K, x.cand, PAIR_HEIGHT + 3, false);
				await settleLong(x.p);
				expect(
					closeOf(x.p.managers[K], x.p.id)?.txid,
					"the close stays after the reverted candidate's report"
				).to.equal(close.getId());
			});
		});
});
