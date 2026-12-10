/**
 * #2187 Step 6c1, diff review NOTE-9 (1.5 with v1.1 SHOULD-4): the two
 * fault arms of the sponsor count told apart on a node with two channels
 * of the profile, B in 5b2's `acrossWorld` (ch1 from C, ch2 to D). A
 * channel's read faults through B's predicate of that channel (a journal
 * fault of ch2 would also fault ch1's decision read), during a status
 * read only.
 *
 * - F9a (the channel's last good read): a forward across B counts 8 (2 on
 *   each channel and, from #2187 Step 6c4, each channel's anchor child's
 *   2); D fails it and C's HTLC is failed back, then ch1's read faults:
 *   ch1 answers its last good 4, ch2 its new 0, so 4 (without the
 *   channel's last read, the floor would answer 8).
 * - F9b (the rule's floor): ch2's read faults from its first read; the
 *   forward counts 4 (ch1, with its anchor child's 2); D fails it, and
 *   with ch2 still faulting the count does not shrink below 4 (without the
 *   floor, 0). Since #2187
 *   Step 6c2 (2.1, 2.2) the forward's check reads ch2 before its out add,
 *   so F9b first forgets that read, as a restart leaves it.
 * - F9b (6c2's reading, diff review MUST-1): without forgetting it, ch2
 *   faulting keeps that last good 0 with the 2 its out add took since and
 *   (Step 6c4, 5.3) the anchor child's 2: 8 while the forward is live (as
 *   F9a reads it), 4 after it failed; both reads faulting first count each
 *   leg's 2 taken since and each anchor child's 2: 8.
 *
 * Mutants are listed in the worker's mutants log (the worker's
 * mutants-<head>.log names each).
 */
import { expect } from 'chai';
import { scratch } from './helpers/channel-type-pairs';
import { preimageOf, withPaymentsSwitch } from './helpers/asset-payments-round';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import {
	acrossWorld,
	type IAcrossWorld
} from './helpers/asset-payments-forward-across';
import { member } from './helpers/asset-payments-held';

/** B's sponsor count, with `faulty` channel ids' reads throwing (their predicate). */
function needed(w: IAcrossWorld, faulty: string[] = []): number {
	const node = w.B.node as unknown as Record<
		string,
		(...a: unknown[]) => unknown
	>;
	const own = node.profileChannel.bind(node);
	node.profileChannel = (...a: unknown[]): unknown => {
		if (faulty.includes((a[0] as Buffer).toString('hex')))
			throw new Error('test: the channel read fails');
		return own(...a);
	};
	try {
		return member<() => { needed: number }>(w.B.node, 'getFinalSponsorStatus')()
			.needed;
	} finally {
		delete node.profileChannel;
	}
}

/** B forgets channel `id`'s last good read, as a restart leaves it. */
function forget(w: IAcrossWorld, id: string): void {
	const node = w.B.node as unknown as {
		sponsorChannels: Map<string, unknown>;
		sponsorTakenSince: Map<string, number>;
	};
	node.sponsorChannels.delete(id);
	node.sponsorTakenSince.delete(id);
}

/** A forward across B, held by D: its out id at D's side. */
async function forward(w: IAcrossWorld): Promise<bigint> {
	const k = w.second.nextId();
	const added = w.cAdd({
		scid: w.second.alias(),
		preimage: preimageOf(101),
		outgoingCltv: w.tip() + 144
	});
	expect(added.ok).to.equal(true);
	await w.settle();
	return k;
}

describe('Routed asset payments: the sponsor count fault arms with two channels (#2187 Step 6c1, diff review NOTE-9, F9a, F9b)', function () {
	this.timeout(60000);
	withAssetOpens();
	const s = scratch('asset-payments-sponsor-status-4-');
	let close: (() => void) | undefined;
	afterEach(() => {
		close?.();
		close = undefined;
		s.release();
	});

	it("F9a. ch1's read faults after the forward failed: its last good 4 plus ch2's 0", async () => {
		await withPaymentsSwitch(async () => {
			const w = await acrossWorld(s, { generation: 5 });
			close = (): void => w.close();
			const k = await forward(w);
			// #2187 Step 6c4 (5.2): each channel adds its anchor child's 2.
			expect(needed(w)).to.equal(8);
			expect(w.second.fail(k).ok).to.equal(true);
			await w.settle();
			expect(needed(w), 'both read').to.equal(0);
			// The last good reads are now ch1 0 and ch2 0: a fresh forward reads 8 again.
			const k2 = await forward(w);
			expect(needed(w)).to.equal(8);
			expect(w.second.fail(k2).ok).to.equal(true);
			await w.settle();
			expect(needed(w, [w.p.id])).to.equal(4);
		});
	});

	it("F9b. ch2's read faults from its first: the forward counts 4, and does not shrink after it failed", async () => {
		await withPaymentsSwitch(async () => {
			const w = await acrossWorld(s, { generation: 5 });
			close = (): void => w.close();
			const k = await forward(w);
			// #2187 Step 6c2 (2.1, 2.2): the forward's check read ch2 before
			// its out add; forgotten, ch2 faults from its first read again.
			forget(w, w.second.id);
			// #2187 Step 6c4 (5.2): ch1's count holds its anchor child's 2.
			expect(needed(w, [w.second.id])).to.equal(4);
			expect(w.second.fail(k).ok).to.equal(true);
			await w.settle();
			expect(needed(w, [w.second.id])).to.equal(4);
		});
	});

	it("F9b (6c2's reading, diff review MUST-1). ch2 read at the forward's check before its out add, then faulting: its last good 0, the 2 taken since and its anchor child's 2 count, 8 while the forward is live and 4 after it failed", async () => {
		await withPaymentsSwitch(async () => {
			const w = await acrossWorld(s, { generation: 5 });
			close = (): void => w.close();
			const k = await forward(w);
			// Both reads faulting count each leg's 2 taken since (a round 3
			// pin): ch1's in and ch2's out; from #2187 Step 6c4 (5.3), with
			// each one's anchor child's 2.
			expect(needed(w, [w.p.id, w.second.id]), 'both faulting').to.equal(8);
			expect(needed(w, [w.second.id]), 'the forward live').to.equal(8);
			expect(w.second.fail(k).ok).to.equal(true);
			await w.settle();
			expect(needed(w, [w.second.id]), 'after it failed').to.equal(4);
		});
	});
});
