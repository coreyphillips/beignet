/**
 * #2151 Step 5c2a, contract section 1 (C0) with amendment v1.1 item 16:
 * the close of a recorded channel is read by the plain arm of
 * `handleFundingSpent`, whatever the record's type and the opening's.
 *
 * - C0 (a): an asset opening converted to plain and back to asset (the
 *   survey's P4 shape). The peer's commitment on record 2's funding is a
 *   force close on both sides, live and after a restart: the listing
 *   says so, the depth is driven off, and no host retract is asked for
 *   (v1.1 item 16). Red on the base, whose asset arm asks only the asset
 *   splice coordinator, the opening's outpoint and a released candidate.
 * - C0 (b): record 2's funding spending record 1's is not a close, live
 *   and after a restart (expected green: the record check stays first).
 * - C0 (c): D5's fixture with two conversions (an era 0 asset splice, to
 *   plain, back to asset): the asset splice's spend of the opening,
 *   reported again after a restart, is not a close. Red on the base,
 *   whose asset arm reads any spend of the opening as a close once the
 *   coordinator has no entry (its restore skips a recorded channel).
 * - C0 (d), the control: an asset record on a plain opening (the survey's
 *   P3 shape) records the peer's commitment on record 1's funding as a
 *   force close, live and after a restart (expected green).
 * - Added after the code (the 5c2a mutation checks): C0 (e), the record
 *   check alone. With the lineage reader answering false (its branch row
 *   count stubbed to 0), record 2's spend of record 1 is still not a
 *   close: the record check comes before the plain arm's lineage test.
 */
import { expect } from 'chai';
import sinon from 'sinon';
import * as bitcoin from 'bitcoinjs-lib';
import { ChannelState } from '../../src/lightning/channel/types';
import { finalBranchReaders } from '../../src/lightning/storage/final-branch-readers';
import { scratch } from './helpers/channel-type-pairs';
import { openingParent } from './helpers/channel-type-record';
import { STUB_COIN } from './helpers/conversion-managers';
import {
	candidateTx,
	closeOf,
	exitOn,
	hasDepth,
	listedState,
	parentTx,
	spent
} from './helpers/conversion-two-exits';
import {
	adoptBoth,
	convertAgain,
	currentTypeOf,
	lineageSpend,
	lockRun,
	recordsOf,
	restartBoth,
	settleLong,
	splicedAssetRun,
	type ILockRun
} from './helpers/conversion-lock';

const other = (i: 0 | 1): 0 | 1 => (1 - i) as 0 | 1;

/**
 * Count side i's host calls to retract an asset funding from now on (a
 * recorded channel makes none, v1.1 item 16).
 */
function countRetracts(r: ILockRun, i: 0 | 1): { calls: number } {
	const count = { calls: 0 };
	const host = r.p.dualFunding[i] as unknown as Record<
		string,
		(...a: unknown[]) => Promise<unknown>
	>;
	const retract = host.retractFunding;
	host.retractFunding = (...a: unknown[]): Promise<unknown> => {
		count.calls++;
		return retract(...a);
	};
	return count;
}

/**
 * Each side observes the peer's own signed commitment on the latest
 * record's funding (the peer's exit, read before the spend) and records
 * a force close: its listing says so and its depth goes off.
 */
async function expectPeerClose(r: ILockRun, when: string): Promise<void> {
	const record = recordsOf(r, 0).at(-1)!;
	const outpoint = {
		txid: r.cand,
		outputIndex: record.funding.fundingOutputIndex
	};
	const commitments = [0, 1].map((i) =>
		bitcoin.Transaction.fromBuffer(exitOn(r, other(i as 0 | 1), r.cand))
	);
	for (const i of [0, 1] as const) {
		expect(
			hasDepth(r, i),
			when + ': side ' + i + ' is at depth first'
		).to.equal(true);
		const retracts = countRetracts(r, i);
		spent(r, i, commitments[i], r.chain.tipHeight, outpoint);
		await settleLong(r.p);
		const close = closeOf(r.p.managers[i], r.p.id);
		expect(
			close && { txid: close.txid, state: close.state },
			when + ': side ' + i + " records the peer's commitment as a force close"
		).to.deep.equal({
			txid: commitments[i].getId(),
			state: ChannelState.FORCE_CLOSED
		});
		expect(
			listedState(r, i),
			when + ': side ' + i + ' lists the channel force closed'
		).to.equal(ChannelState.FORCE_CLOSED);
		expect(
			hasDepth(r, i),
			when + ': side ' + i + "'s depth is driven off"
		).to.equal(false);
		expect(
			retracts.calls,
			when + ': side ' + i + "'s host is asked for no retract"
		).to.equal(0);
	}
}

describe('The close of a recorded channel (#2151 Step 5c2a, section 1)', function () {
	this.timeout(180000);
	const s = scratch('conversion-era-close-');
	after(() => s.release());
	afterEach(() => {
		STUB_COIN.salt = '';
	});

	it("C0 (a). an asset opening converted to plain and back to asset: the peer's commitment on record 2's funding is a force close on both sides, live and after a restart, listed as such with the depth driven off and no host retract (v1.1 item 16)", async () => {
		const r = await lockRun(s, 'asset');
		await adoptBoth(r);
		const { r2 } = await convertAgain(r, ' C0 a');
		await adoptBoth(r2);
		for (const i of [0, 1] as const)
			expect(
				recordsOf(r2, i).map((x) => x.type),
				'side ' + i + "'s records"
			).to.deep.equal(['plain', 'asset']);
		await expectPeerClose(r2, 'live');
		await restartBoth(r2);
		await expectPeerClose(r2, 'after a restart');
	});

	it("C0 (b) (expected green). record 2's funding spending record 1's is not a close, live and after a restart", async () => {
		const r = await lockRun(s, 'asset');
		await adoptBoth(r);
		const { r2 } = await convertAgain(r, ' C0 b');
		await adoptBoth(r2);
		const record2 = candidateTx(r2);
		const record1 = { txid: r.cand, outputIndex: r.candIndex };
		const check = (when: string): void => {
			for (const i of [0, 1] as const) {
				spent(r2, i, record2, r2.height, record1);
				expect(
					closeOf(r2.p.managers[i], r2.p.id),
					when + ': side ' + i + ' records no close'
				).to.equal(undefined);
				expect(
					lineageSpend(r2.p.managers[i], r2.p.id, record1, r2.cand),
					when +
						': side ' +
						i +
						" reads record 2's spend of record 1 as lineage"
				).to.equal(true);
			}
		};
		check('live');
		await restartBoth(r2);
		check('after a restart');
	});

	it("C0 (e) (the 5c2a mutation checks, A2). with the lineage reader answering false (its branch row count stubbed to 0), record 2's funding spending record 1's is still not a close on either side: the record check alone holds it", async () => {
		const r = await lockRun(s, 'asset');
		await adoptBoth(r);
		const { r2 } = await convertAgain(r, ' C0 e');
		await adoptBoth(r2);
		const record2 = candidateTx(r2);
		const record1 = { txid: r.cand, outputIndex: r.candIndex };
		const stubs = [0, 1].map((i) =>
			sinon
				.stub(finalBranchReaders(r2.p.stores[i])!, 'finalBranchRows')
				.returns(0)
		);
		try {
			for (const i of [0, 1] as const) {
				expect(
					lineageSpend(r2.p.managers[i], r2.p.id, record1, r2.cand),
					'side ' + i + "'s lineage test answers false with no branch rows"
				).to.equal(false);
				spent(r2, i, record2, r2.height, record1);
				expect(
					closeOf(r2.p.managers[i], r2.p.id),
					'side ' + i + " records no close for record 2's spend of record 1"
				).to.equal(undefined);
			}
		} finally {
			for (const stub of stubs) stub.restore();
		}
	});

	it("C0 (c). D5's fixture with two conversions (an era 0 asset splice, to plain, back to asset): the asset splice's spend of the opening, reported again after a restart, is not a close on either side", async () => {
		const { r } = await splicedAssetRun(s);
		const splice = parentTx(r, r.G);
		expect(splice.getId(), 'the first parent is the asset splice').to.equal(
			r.parent
		);
		const opening = openingParent(r.p.stores[0], r.p.id);
		const spentOpening = {
			txid: opening.tx.getId(),
			outputIndex: opening.index
		};
		await adoptBoth(r);
		const { r2 } = await convertAgain(r, ' C0 c');
		await adoptBoth(r2);
		for (const i of [0, 1] as const)
			expect(currentTypeOf(r2, i), 'side ' + i + "'s current type").to.equal(
				'asset'
			);
		await restartBoth(r2);
		for (const i of [0, 1] as const) {
			spent(r2, i, splice, r.height - 10, spentOpening);
			expect(
				closeOf(r2.p.managers[i], r2.p.id),
				'after a restart: side ' +
					i +
					" records no close for the asset splice's spend of the opening"
			).to.equal(undefined);
			expect(
				listedState(r2, i),
				'after a restart: side ' + i + ' does not list the channel force closed'
			).to.not.equal(ChannelState.FORCE_CLOSED);
			expect(
				hasDepth(r2, i),
				'after a restart: side ' + i + ' keeps its depth'
			).to.equal(true);
		}
	});

	it("C0 (d) (expected green, the control). an asset record on a plain opening: the peer's commitment on record 1's funding is a force close on both sides, live and after a restart", async () => {
		const r = await lockRun(s, 'plain');
		await adoptBoth(r);
		for (const i of [0, 1] as const)
			expect(currentTypeOf(r, i), 'side ' + i + "'s current type").to.equal(
				'asset'
			);
		await expectPeerClose(r, 'live');
		await restartBoth(r);
		await expectPeerClose(r, 'after a restart');
	});
});
