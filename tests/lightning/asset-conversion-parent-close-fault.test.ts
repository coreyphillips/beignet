/**
 * #2352: a one-time failure of the `conversion-parent-closed` write, in
 * P9's world (a released conversion whose parent the taker's commitment
 * closes). The device commits the row before the wallet does, so a write
 * that throws may still have ended the conversion:
 * - F1: the row landed and reads back at once: the end finishes in the
 *   same report;
 * - F2: the row landed and does not read until the next block: that block
 *   finishes it from the row, whichever close is reported then;
 * - F3: the row never landed: the next report writes it;
 * - F4: as F2, on a fork that confirms the candidate, so no close is
 *   reported again.
 * In each the giver's device releases the coin and its host hears the
 * close once, with one row and no restart.
 */
import { expect } from 'chai';
import sinon from 'sinon';
import * as bitcoin from 'bitcoinjs-lib';
import type { FinalOpeningAuthority } from '../../src/lightning/storage/final-opening-authority';
import { scratch } from './helpers/channel-type-pairs';
import { depthOf, DIRECTION, PAIRS } from './helpers/conversion-lock';
import { lastAttemptRow } from './helpers/conversion-revert';
import { deviceOf, releaseSlots } from './helpers/conversion-input-release';
import {
	closeAt,
	entryOf,
	p9Depth,
	p9Mempool,
	p9World,
	parentClosedRows,
	revertContexts,
	rowsOf,
	settleLong,
	STUCK_TEXTS,
	type IP9World
} from './helpers/conversion-stuck';
import { dropParent, report } from './helpers/conversion-two-exits';

const SCOPE = 'conversion/';

/** The giver's device throws at its next commit of the scope: before it, or after it with the scope's reads failing until `heal` when `unread`. */
function failNextCommit(
	device: FinalOpeningAuthority,
	at: 'before' | 'after',
	unread = false
): { failed: () => boolean; heal: () => void } {
	const commit = device.commitLifecycleEntry.bind(device);
	const read = device.lifecycleRecord.bind(device);
	let failed = false;
	let down = false;
	const commits = sinon
		.stub(device, 'commitLifecycleEntry')
		.callsFake((slot: string, value: string): void => {
			const fail = !failed && slot.startsWith(SCOPE);
			if (!fail || at === 'after') commit(slot, value);
			if (!fail) return;
			failed = true;
			down = unread;
			throw new Error('fixture: one write failure');
		});
	const reads = sinon
		.stub(device, 'lifecycleRecord')
		.callsFake((slot: string): ReturnType<typeof read> => {
			if (down && slot.startsWith(SCOPE))
				throw new Error('fixture: the scope does not read');
			return read(slot);
		});
	return {
		failed: () => failed,
		heal: (): void => {
			commits.restore();
			reads.restore();
		}
	};
}

/** The giver's end has not finished: its coin is bound and its host untold. */
function expectUnfinished(w: IP9World): void {
	const { x } = w;
	expect(releaseSlots(x.p.stores[x.G]), 'no release yet').to.deep.equal([]);
	expect(revertContexts(x, x.G), 'the host is untold').to.deep.equal([]);
	expect(entryOf(x, x.G), 'the entry stands').to.not.equal(undefined);
}

/** The giver's end finished once: one row, the coin released, the host told, the attempt closed. */
function expectFinished(w: IP9World, what: string): void {
	const { x } = w;
	expect(
		parentClosedRows(x, x.G).map((r): unknown[] => [r.closeTxid, r.height]),
		what + ': one row'
	).to.deep.equal([[w.close.getId(), w.H]]);
	expect(
		releaseSlots(x.p.stores[x.G]),
		what + ': the device released the coin'
	).to.have.length(1);
	expect(
		revertContexts(x, x.G).map((c): unknown[] => [
			c.cause,
			c.conflictTxid,
			c.conflictHeight
		]),
		what + ': the host heard once'
	).to.deep.equal([['parent-close', w.close.getId(), w.H]]);
	expect(
		rowsOf(x, x.G, 'conversion-revert-told'),
		what + ': told'
	).to.have.length(1);
	expect(entryOf(x, x.G), what + ': the entry went').to.equal(undefined);
	expect(lastAttemptRow(x, x.G), what + ': the attempt').to.deep.include({
		kind: 'conversion-withdrawn',
		reason: STUCK_TEXTS.reason
	});
}

describe('Asset conversion parent close fault (#2352: a failed write of the end)', function () {
	this.timeout(150000);
	const s = scratch('conversion-parent-close-fault-');
	after(() => s.release());
	afterEach(() => sinon.restore());

	for (const kind of PAIRS)
		describe(`${kind} parent (${DIRECTION[kind]})`, () => {
			/** The close 5 deep on both sides, then the fault armed at the giver. */
			async function toFiveDeep(
				at: 'before' | 'after',
				unread = false
			): Promise<{ w: IP9World; fault: ReturnType<typeof failNextCommit> }> {
				const w = await p9World(s, kind, 'timer');
				await p9Mempool(w);
				for (const d of [1, 5]) await p9Depth(w, d);
				const fault = failNextCommit(deviceOf(w.x.p.stores[w.x.G]), at, unread);
				await p9Depth(w, 6);
				expect(fault.failed(), 'fixture: the write threw').to.equal(true);
				return { w, fault };
			}

			it('F1. the row landed: the same report releases the coin and tells the host, and later reports and a restart add nothing', async () => {
				const { w } = await toFiveDeep('after');
				expectFinished(w, '6 deep');
				for (const d of [7, 8]) await p9Depth(w, d);
				expectFinished(w, '8 deep');
				await w.x.p.restart(w.x.G);
				await settleLong(w.x.p);
				expectFinished(w, 'restarted');
			});

			it('F2. the row landed and does not read until the next block: the next block finishes the end from the row', async () => {
				const { w, fault } = await toFiveDeep('after', true);
				fault.heal();
				expectUnfinished(w);
				await p9Depth(w, 7);
				expectFinished(w, '7 deep');
				await p9Depth(w, 8);
				expectFinished(w, '8 deep');
			});

			it("F2b. as F2, the next report naming another close of the parent: the end keeps the row's close", async () => {
				const { w, fault } = await toFiveDeep('after', true);
				fault.heal();
				expectUnfinished(w);
				const other = bitcoin.Transaction.fromBuffer(w.close.toBuffer());
				other.locktime = w.close.locktime + 1;
				await closeAt(w.x, [w.x.G], other, w.H, w.H + 6);
				expectFinished(w, '7 deep');
			});

			it('F3. the row never landed: the next report writes it and finishes the end', async () => {
				const { w } = await toFiveDeep('before');
				expect(parentClosedRows(w.x, w.x.G), 'no row').to.deep.equal([]);
				expectUnfinished(w);
				await p9Depth(w, 7);
				expectFinished(w, '7 deep');
			});

			it('F4. as F2, on a fork that confirms the candidate: with no close reported again, the next block finishes the end from the row and the depth the entry held goes', async () => {
				const { w, fault } = await toFiveDeep('after', true);
				const { x } = w;
				const forkBlock = async (tip: number): Promise<void> => {
					x.p.managers[x.G].handleNewBlock(tip);
					report(x, x.G, x.cand, w.H);
					await settleLong(x.p);
				};
				dropParent(x, x.G);
				await forkBlock(w.H + 6);
				fault.heal();
				expectUnfinished(w);
				expect(depthOf(x, x.G), 'the entry holds the depth').to.equal(true);
				x.p.managers[x.G].handleNewBlock(w.H + 7);
				await settleLong(x.p);
				expectFinished(w, 'the next block');
				expect(depthOf(x, x.G), 'the depth went').to.equal(false);
				await forkBlock(w.H + 8);
				expectFinished(w, 'a later block');
			});
		});
});
