/**
 * #2151 Step 5c2b1, contract sections 2, 7 and 8 with amendments v1.1
 * items 4, 8 and 21 and v1.2 item 4: close detection of a converted
 * channel's asset era with an in-era asset splice, on the P3 and P4
 * shapes.
 *
 * - L4 (a): our own pending candidate's spend of the record's funding is
 *   no close, live and after a restart, with the coordinator's entry and
 *   without it (v1.1 item 21).
 * - L4 (b): the peer's commitment on the record's funding while the child
 *   is pending is a close.
 * - L4 (c) (v1.1 item 8): the peer's commitment on the pending child, seen
 *   before the lock, is a close that names the child's output, and it
 *   stops the coordinator's verification: the next observation of the
 *   child asks the host nothing and locks nothing.
 * - L4 (d): once adopted, the child's spend of the record's funding is no
 *   close and reads as lineage (`fundingLineageSpend`), in the current
 *   era and, after a later conversion over the child, as a past era.
 * - L4 (e) (v1.2 item 4): a mempool-only close of the adopted child is
 *   cleared by the child's next report at a height, and so during a later
 *   conversion's release over the child.
 * - L4 (f) (v1.1 item 4): after a round, the funding info read for the
 *   peer's revoked commitment on the child at the splice's state names
 *   the child as `closing`.
 *
 * The listing's hold (v1.1 item 4) keeps its pin in
 * `asset-conversion-reorg-3` J1, which lists a held asset record ERRORED
 * with its balances.
 */
import { expect } from 'chai';
import { Transaction } from 'bitcoinjs-lib';
import { scratch, type Scratch } from './helpers/channel-type-pairs';
import { STUB_COIN } from './helpers/conversion-managers';
import { closeOf, spent } from './helpers/conversion-two-exits';
import { ChannelState } from '../../src/lightning/channel/types';
import { assetSpliceUpdateHead } from '../../src/lightning/storage/asset-update-history';
import {
	adoptBoth,
	closeKept,
	convertAgain,
	coordinatorHas,
	expectPayment,
	forgetFunding,
	fundAssetEraSplice,
	importedOf,
	lineageSpend,
	lockRun,
	observeAssetChild,
	recordOutpoint,
	recordsOf,
	restartOver,
	spliceReceiptsOf,
	type IAssetEraChild,
	type ILockRun
} from './helpers/conversion-lock';

const I = 0 as const;
const PEER = 1 as const;

/** The P3 or P4 asset record, adopted. */
async function shape(
	s: Scratch,
	kind: 'P3' | 'P4',
	label: string
): Promise<ILockRun> {
	const r = await lockRun(s, kind === 'P3' ? 'plain' : 'asset');
	await adoptBoth(r);
	if (kind === 'P3') return r;
	const { r2 } = await convertAgain(r, ' ' + label);
	await adoptBoth(r2);
	return r2;
}

/** Side i's recorded close is forgotten, so the next check starts clean. */
const clearClose = (r: ILockRun, i: 0 | 1): void => {
	(
		r.p.managers[i] as unknown as { finalObservedClose: Map<string, unknown> }
	).finalObservedClose.delete(r.p.id);
};

/** Side i's coordinator loses its entry for `txid`, as a start that did not restore it. */
const dropEntry = (r: ILockRun, i: 0 | 1, txid: string): void => {
	(
		r.p.managers[i] as unknown as {
			assetSpliceConfirmation: { entries: Map<string, unknown> };
		}
	).assetSpliceConfirmation.entries.delete(r.p.id + '/' + txid);
};

/** The peer's own commitment on the child at the splice's state, from its receipt. */
function peerOnChild(r: ILockRun, child: IAssetEraChild): Transaction {
	const receipt = spliceReceiptsOf(r, PEER).find(
		(e) => e.candidate.fundingTxid === child.txid
	);
	expect(receipt, "the peer's receipt of the child").to.not.equal(undefined);
	return Transaction.fromHex(receipt!.candidate.localCommitment);
}

/** The peer's current commitment on `outpoint`, from its committed round. */
function peerCurrentOn(r: ILockRun, outpoint: string): Transaction {
	const member = assetSpliceUpdateHead(
		r.p.stores[PEER],
		r.p.id
	).committed?.members.find(
		(m) => m.fundingTxid + ':' + m.outputIndex === outpoint
	);
	expect(member, "the peer's committed member on " + outpoint).to.not.equal(
		undefined
	);
	return Transaction.fromHex(member!.localCommitment);
}

const at = (outpoint: string): { txid: string; outputIndex: number } => {
	const [txid, index] = outpoint.split(':');
	return { txid, outputIndex: Number(index) };
};

/**
 * L4 (e) on side I: the watcher's mempool spend of the child (the child's
 * output reported with no height and its depth forgotten, the spend at 0)
 * is a close; the child's next report at a height clears it.
 */
async function expectMempoolCloseCleared(
	r: ILockRun,
	child: IAssetEraChild,
	commitment: Transaction,
	label: string
): Promise<void> {
	forgetFunding(r, I, child.txid);
	spent(r, I, commitment, 0, at(child.outpoint));
	expect(
		closeKept(r, I),
		label + ': side 0 records the mempool spend of the child as a close'
	).to.equal(true);
	r.p.managers[I].observeFinalFunding(r.p.id, child.txid, child.height!, false);
	expect(
		closeKept(r, I),
		label +
			": side 0's mempool close is cleared by the child's report at a height"
	).to.equal(false);
	await observeAssetChild(r, child, [I]);
}

async function closeDetection(r: ILockRun, label: string): Promise<void> {
	const record = recordOutpoint(recordsOf(r, I).at(-1)!);
	await expectPayment(r, r.G, label + ' a round in the era');
	const child = await fundAssetEraSplice(r, label);
	// (a) Our own pending candidate's spend of the record's funding.
	const pendingSpend = (when: string): void => {
		for (const entry of [true, false]) {
			if (!entry) dropEntry(r, I, child.txid);
			expect(
				coordinatorHas(r, I, child.txid),
				label +
					', ' +
					when +
					': side 0 holds a coordinator entry for the child: ' +
					entry
			).to.equal(entry);
			spent(r, I, child.tx, 0, at(record));
			expect(
				closeOf(r.p.managers[I], r.p.id),
				label +
					', ' +
					when +
					(entry ? ', with' : ', without') +
					" the coordinator's entry: side 0 records no close for its own pending child's spend of the record's funding"
			).to.equal(undefined);
			clearClose(r, I);
		}
		// The start's restore, on the current manager.
		r.p.managers[I].restoreAssetSpliceWatches(r.p.id);
	};
	pendingSpend('live');
	await restartOver(r, [[r.cand, r.height]]);
	pendingSpend('after a restart');
	// (b) The peer's commitment on the record's funding while pending.
	spent(r, I, peerCurrentOn(r, record), 0, at(record));
	expect(
		closeOf(r.p.managers[I], r.p.id)?.state,
		label +
			": side 0 records the peer's commitment on the record's funding while the child is pending as a close"
	).to.equal(ChannelState.FORCE_CLOSED);
	clearClose(r, I);
	// (c) The peer's commitment on the pending child, before the lock. The
	// child spent the record's funding, so the watcher forgot its depth (a
	// record funding at depth clears a close by its own watch).
	forgetFunding(r, I, r.cand);
	const onChild = peerOnChild(r, child);
	spent(r, I, onChild, r.chain.tipHeight, at(child.outpoint));
	expect(
		closeOf(r.p.managers[I], r.p.id)?.spends,
		label +
			": side 0's close of the pending child names the child's output (v1.1 item 8)"
	).to.deep.equal([child.outpoint]);
	const calls = child.calls[I].length;
	await observeAssetChild(r, child, [I]);
	expect(
		child.calls[I].slice(calls),
		label + ": the coordinator asks side 0's host nothing for the closed child"
	).to.deep.equal([]);
	expect(importedOf(r, I), label + ': side 0 adopts nothing').to.deep.equal([]);
	clearClose(r, I);
	// (d) The adoption, then the child's spend is lineage.
	await observeAssetChild(r, child);
	for (const i of [0, 1] as const)
		expect(
			importedOf(r, i),
			label + ': side ' + i + ' adopts the child'
		).to.include(child.txid);
	spent(r, I, child.tx, child.height!, at(record));
	expect(
		closeOf(r.p.managers[I], r.p.id),
		label +
			": side 0 records no close for the adopted child's spend of the record's funding"
	).to.equal(undefined);
	expect(
		lineageSpend(r.p.managers[I], r.p.id, at(record), child.txid),
		label + ": side 0's fundingLineageSpend(record, child) in the current era"
	).to.equal(true);
	// (e) A mempool-only close of the adopted child.
	await expectMempoolCloseCleared(r, child, onChild, label + ' (adopted)');
	// (f) After a round, the peer's revoked commitment on the child at the splice's state is found as closing.
	await expectPayment(r, r.K, label + ' after the adoption');
	const closing = r.p.stores[I].loadAssetSpliceFundingInfo(
		r.p.id,
		onChild.getId()
	).closing;
	expect(
		closing && closing.fundingTxid + ':' + closing.outputIndex,
		label +
			": side 0's funding info names the child as closing for the peer's revoked commitment at the splice's state (v1.1 item 4)"
	).to.equal(child.outpoint);
	// (e) again, in a later conversion's release over the child, then (d) as a past era.
	const { r2 } = await convertAgain(r, ' ' + label + ' later');
	expect(
		r2.parent + ':' + r2.parentIndex,
		label + ": G's release parent is the child"
	).to.equal(child.outpoint);
	await expectMempoolCloseCleared(
		r2,
		child,
		peerCurrentOn(r2, child.outpoint),
		label + ' (released)'
	);
	await adoptBoth(r2);
	expect(
		lineageSpend(r2.p.managers[I], r2.p.id, at(record), child.txid),
		label + ": side 0's fundingLineageSpend(record, child) as a past era"
	).to.equal(true);
}

describe('Asset splices on a converted channel 7 (#2151 Step 5c2b1, sections 2, 7 and 8: close detection)', function () {
	this.timeout(180000);
	const s = scratch('conversion-asset-era-7-');
	after(() => s.release());
	afterEach(() => {
		STUB_COIN.salt = '';
	});

	for (const kind of ['P3', 'P4'] as const)
		it(
			'L4 (' +
				kind +
				"). our own pending child is no close, live and after a restart, with and without the coordinator's entry; the peer's commitment on the record's funding is; a commitment on the pending child names its output and stops the coordinator; the adopted child is lineage now and as a past era; a mempool close of the child clears at its next report, also in a later release; the funding info finds the revoked child commitment as closing",
			async () => {
				await closeDetection(await shape(s, kind, 'L4 ' + kind), 'L4 ' + kind);
			}
		);
});
