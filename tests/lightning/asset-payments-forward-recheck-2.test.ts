/**
 * Issue #2398: how a forward ends that was taken while the outgoing
 * channel's adopted asset splice was being proved again
 * (helpers/asset-payments-recheck.ts), so whose add waits in B's outbox.
 * Whatever becomes of the check, the add goes out once or never, F's HTLC
 * is failed back in time when it never does, and B's host hears each leg's
 * end once.
 *
 * - W1: two checks fail, a third proves the splice.
 * - W2: no check answers: closed 24 blocks before the outgoing expiry.
 * - W3: the check finds the splice in another block.
 * - W4: a block finds the splice out of its block.
 * - W5: the channel goes to the chain.
 * - W6: C disconnects, the check ends meanwhile, C is back; and with the
 *   check still running at C's return.
 * - W7: B crashes, and the new process proves the splice; and with its
 *   first check held.
 * - W8: the chain server is away, so B hears of no block: 3 and 100 blocks.
 * - W9: ten payments and a fulfil during one check.
 *
 * The outbox's own ends, whatever the funding, are
 * asset-payments-forward-out-2's O8a and O8b, a cooperative close
 * asset-close's, and the stops between the row, the link and the add
 * asset-payments-forward-out-restart's R1 to R3. Texts are literals.
 */
import { expect } from 'chai';
import { scratch } from './helpers/channel-type-pairs';
import { withPaymentsSwitch } from './helpers/asset-payments-round';
import { closesOf, requestExit } from './helpers/asset-payments-outbox';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import {
	endsText,
	hex8,
	reasonsSince
} from './helpers/asset-payments-forward-across';
import {
	QUIET,
	TAKES_NONE,
	TCF,
	expectPaid,
	expectWaits,
	heldOn,
	mark,
	payThrough,
	recheckWorld,
	type IMark,
	type IRecheckWorld
} from './helpers/asset-payments-recheck';

/** The reason of a forward past the HTLCs B offers at once. */
const ALL_OFFERED =
	'the node has 8 asset HTLCs open on the outgoing channel and offers no more than 8 at once';

/** The add still waits: nothing told, F's HTLC held, nothing signed or sent. */
function stillWaits(r: IRecheckWorld, from: IMark, id: bigint): void {
	const { w } = r;
	expect(w.links()).to.deep.equal([`offered-${from.out} <- F:${id}`]);
	expect(w.lane.htlcs.has(id), "F's HTLC is held").to.equal(true);
	expect(w.ends.length, 'no end told').to.equal(from.ends);
	expect(heldOn(w)).to.deep.equal({
		htlcs: 1,
		outbox: 1,
		roundInProgress: false
	});
	expect(
		w.B.store.assetSpliceUpdateHead(w.p.id).nextNumber,
		'no round'
	).to.equal(from.round);
}

/**
 * The add closed by `cause`: F failed once, B's host told each end once, C
 * never offered anything. `late`: F's HTLCs refused at once meanwhile.
 */
function failedBack(
	r: IRecheckWorld,
	from: IMark,
	id: bigint,
	cause: string,
	late: readonly bigint[] = []
): void {
	const { w } = r;
	expect(closesOf(w.B.store, w.p.id).map((c) => c.cause)).to.deep.equal([
		cause
	]);
	expect(w.lane.failed.slice(from.failed)).to.deep.equal(
		[...late, id].map((x): string => `${x} origin 0 code ${TCF}`)
	);
	expect(endsText(w, from.ends).sort()).to.deep.equal([
		`incoming failed ${hex8(w.lane.id)}`,
		`outgoing never-offered ${hex8(w.p.channelId)}`
	]);
	expect(w.links()).to.deep.equal([]);
	expect(w.rows()).to.deep.equal([]);
	expect(heldOn(w)).to.deep.equal(QUIET);
	expect(heldOn(w, w.C), 'C has nothing').to.deep.equal(QUIET);
	expect(
		w.B.store.assetSpliceUpdateHead(w.p.id).nextNumber,
		'no round'
	).to.equal(from.round);
}

/** A forward now is refused at once, the host unasked: its id on F. */
async function refusesNow(r: IRecheckWorld, what: string): Promise<bigint> {
	const { w } = r;
	const from = mark(w);
	const late = payThrough(w);
	await w.settle();
	expect(w.lane.failed.slice(from.failed), what).to.deep.equal([
		`${late} origin 0 code ${TCF}`
	]);
	expect(reasonsSince(w, from.logs), what).to.deep.equal([TAKES_NONE]);
	expect(w.asks.length, what).to.equal(from.asks);
	return late;
}

/**
 * B's chain server stops answering: the check under way fails, as does each
 * later one, and no header comes. The returned call brings it back.
 */
function serverAway(r: IRecheckWorld): () => void {
	const { w, reads } = r;
	const backend = (
		w.B.node as unknown as { _chainBackend: Record<string, unknown> }
	)._chainBackend;
	const before = backend.listUnspent;
	backend.listUnspent = async (): Promise<never> => {
		throw new Error('test: the chain server is away');
	};
	reads.refuse(w.B.side);
	return (): void => {
		backend.listUnspent = before;
		reads.prove(w.B.side);
	};
}

describe("Routed asset payments: the ends of a forward taken while its channel's splice is proved again (#2398)", function () {
	this.timeout(90000);
	withAssetOpens();
	const s = scratch('asset-payments-forward-recheck-2-');
	let r: IRecheckWorld | undefined;
	afterEach(() => {
		r?.w.close();
		r = undefined;
		s.release();
	});

	it('W1 (6). the check fails, and the next one: the add waits, a new forward is refused at once, and the check that proves the splice sends the add once', async () => {
		await withPaymentsSwitch(async () => {
			r = await recheckWorld(s, 'w1');
			const { w, reads } = r;
			const B = w.B.side;
			await r.leaveChecking();
			const from = mark(w);
			const id = payThrough(w);
			await w.settle();
			expectWaits(w, from, id);
			for (const n of [1, 2]) {
				if (n > 1) {
					await r.leaveChecking();
					await refusesNow(r, 'the next check running');
				}
				reads.refuse(B);
				await w.settle();
				await refusesNow(r, 'after failure ' + n);
				stillWaits(r, from, id);
			}
			reads.prove(B);
			await r.recheck();
			await w.settle();
			expectPaid(w, from, [id]);
		});
	});

	it('W2 (6). no check answers for three blocks: the add closes 24 blocks before its expiry, F is failed once with 64 blocks left, and a proof after that sends nothing', async () => {
		await withPaymentsSwitch(async () => {
			r = await recheckWorld(s, 'w2');
			const { w, reads } = r;
			await r.leaveChecking();
			const from = mark(w);
			const expiry = w.tip() + 27;
			const id = payThrough(w, { outgoingCltv: expiry });
			await w.settle();
			expectWaits(w, from, id);
			const incoming = w.lane.htlcs.get(id)!.cltvExpiry;
			for (let n = 0; n < 2; n++) {
				await r.block();
				stillWaits(r, from, id);
			}
			await r.block();
			expect(w.tip()).to.equal(expiry - 24);
			expect(incoming - w.tip()).to.equal(64);
			failedBack(r, from, id, 'expiry');
			reads.prove(w.B.side);
			await r.block();
			await w.settle();
			failedBack(r, from, id, 'expiry');
			expect(w.nextId(), 'the id is free again').to.equal(from.out);
		});
	});

	it('W3 (6). the check finds the splice in another block: nothing goes on it, a new forward is refused at once, and F is failed once when the add closes', async () => {
		await withPaymentsSwitch(async () => {
			r = await recheckWorld(s, 'w3');
			const { w, reads, height } = r;
			await r.leaveChecking();
			const from = mark(w);
			const expiry = w.tip() + 27;
			const id = payThrough(w, { outgoingCltv: expiry });
			await w.settle();
			expectWaits(w, from, id);
			reads.chain.remine(height);
			reads.prove(w.B.side);
			await w.settle();
			expect(
				w.B.store.loadAssetSpliceFundingInfo(w.p.id).reconciliation,
				'the splice is to reconcile'
			).to.equal(true);
			const late = await refusesNow(r, 'another block');
			stillWaits(r, from, id);
			while (w.tip() < expiry - 24) await r.block();
			failedBack(r, from, id, 'expiry', [late]);
		});
	});

	it('W4 (6). a block finds the splice back in the mempool while its check still runs: nothing goes on it, and F is failed once when the add closes', async () => {
		await withPaymentsSwitch(async () => {
			r = await recheckWorld(s, 'w4');
			const { w, reads, splice, book } = r;
			await r.leaveChecking();
			const from = mark(w);
			const expiry = w.tip() + 27;
			const id = payThrough(w, { outgoingCltv: expiry });
			await w.settle();
			expectWaits(w, from, id);
			for (const chain of book.chains.values())
				chain.confirmed.delete(splice.getId());
			await r.block();
			reads.prove(w.B.side);
			await w.settle();
			// One answer without it only makes the splice wait (#2417).
			expect(
				w.B.store.loadAssetSpliceFundingInfo(w.p.id).reconciliation,
				'after one answer without it'
			).to.equal(false);
			const once = await refusesNow(r, 'after one answer without it');
			stillWaits(r, from, id);
			await r.block();
			await w.settle();
			expect(
				w.B.store.loadAssetSpliceFundingInfo(w.p.id).reconciliation,
				'the splice is to reconcile'
			).to.equal(true);
			const late = await refusesNow(r, 'out of its block');
			stillWaits(r, from, id);
			while (w.tip() < expiry - 24) await r.block();
			failedBack(r, from, id, 'expiry', [once, late]);
		});
	});

	it("W5 (6). the channel's exit requested while the add waits: the next block closes it, and F is failed once, the check still running", async () => {
		await withPaymentsSwitch(async () => {
			r = await recheckWorld(s, 'w5');
			const { w, reads } = r;
			await r.leaveChecking();
			const from = mark(w);
			const id = payThrough(w);
			await w.settle();
			expectWaits(w, from, id);
			requestExit(w.B.store, w.p.id);
			await r.block();
			failedBack(r, from, id, 'exit');
			reads.prove(w.B.side);
			await r.block();
			failedBack(r, from, id, 'exit');
		});
	});

	for (const [n, ending] of [
		'the check ends while it is away',
		'the check still runs at its return'
	].entries())
		it(`W6 (6), ${ending}. C disconnects while the add waits: it goes once, after C's return and the proof`, async () => {
			await withPaymentsSwitch(async () => {
				r = await recheckWorld(s, 'w6-' + n);
				const { w, reads } = r;
				await r.leaveChecking();
				const from = mark(w);
				const id = payThrough(w);
				await w.settle();
				expectWaits(w, from, id);
				w.cut();
				await w.settle();
				stillWaits(r, from, id);
				if (n === 0) {
					reads.prove(w.B.side);
					await w.settle();
					stillWaits(r, from, id);
					await w.reconnect();
				} else {
					await w.reconnect();
					stillWaits(r, from, id);
					reads.prove(w.B.side);
				}
				await w.settle();
				await w.settle();
				expectPaid(w, from, [id]);
			});
		});

	for (const [n, start] of [
		'the new process proves the splice at once',
		"the new process's first check is held too"
	].entries())
		it(`W7 (6), ${start}. B crashes while the add waits: F stays held, and the add goes once, the host asked once`, async () => {
			await withPaymentsSwitch(async () => {
				r = await recheckWorld(s, 'w7-' + n);
				const { w, reads } = r;
				const B = w.B.side;
				await r.leaveChecking();
				const from = mark(w);
				const id = payThrough(w);
				await w.settle();
				expectWaits(w, from, id);
				reads.forget(B);
				if (n === 0) reads.prove(B);
				await w.crash({ connect: false, fundingLate: true });
				await w.reconnect();
				stillWaits(r, from, id);
				await w.pair.fund(B);
				if (n === 1) {
					expect(reads.waiting(B), 'its first check').to.be.above(0);
					stillWaits(r, from, id);
					reads.prove(B);
				}
				await w.settle();
				await w.settle();
				expect(w.asks.length - from.asks, 'asked once').to.equal(1);
				expectPaid(w, from, [id]);
			});
		});

	for (const [blocks, left] of [
		[3, 64],
		[100, -33]
	] as const)
		it(`W8 (6), ${blocks} blocks. the chain server is away, so B hears of no block: the add waits through each failed check, and the first header closes it with ${left} blocks left of F's HTLC`, async () => {
			await withPaymentsSwitch(async () => {
				r = await recheckWorld(s, 'w8-' + blocks);
				const { w, book } = r;
				await r.leaveChecking();
				const from = mark(w);
				const id = payThrough(w, { outgoingCltv: w.tip() + 27 });
				await w.settle();
				expectWaits(w, from, id);
				const incoming = w.lane.htlcs.get(id)!.cltvExpiry;
				const back = serverAway(r);
				await w.settle();
				for (let n = 0; n < 3; n++) await r.recheck();
				const late = await refusesNow(r, 'the server away');
				stillWaits(r, from, id);
				back();
				await book.advanceTo(w.tip() + blocks);
				await w.settle();
				expect(incoming - w.tip()).to.equal(left);
				failedBack(r, from, id, 'expiry', [late]);
			});
		});

	it('W9 (6). ten payments and a fulfil during one check: eight adds wait, which is all B offers at once, two are refused at once for that, and the fulfil and the eight go after the proof', async () => {
		await withPaymentsSwitch(async () => {
			r = await recheckWorld(s, 'w9', { outLane: true });
			const { w, reads } = r;
			const preimage = Buffer.alloc(32, 0x77);
			expect(w.cAdd({ scid: w.outLane.alias, preimage }).ok).to.equal(true);
			await w.settle();
			await r.leaveChecking();
			const from = mark(w);
			const ids = Array.from({ length: 10 }, (): bigint => payThrough(w));
			w.outLane.fulfil(w.outLane.adds.at(-1)!.id, preimage);
			await w.settle();
			expect(w.lane.failed.slice(from.failed)).to.deep.equal(
				ids.slice(8).map((x): string => `${x} origin 0 code ${TCF}`)
			);
			expect(reasonsSince(w, from.logs)).to.deep.equal([
				ALL_OFFERED,
				ALL_OFFERED
			]);
			expect(heldOn(w), 'eight adds and the fulfil').to.deep.equal({
				htlcs: 8,
				outbox: 9,
				roundInProgress: false
			});
			expect(w.p.link.sent.length, 'nothing sent to C').to.equal(from.sent);
			expect(w.cFulfilled, 'C not paid yet').to.deep.equal([]);
			reads.prove(w.B.side);
			for (let n = 0; n < 4; n++) await w.settle();
			expect(
				w.lane.fulfilled.slice(from.fulfilled).map((x) => x.split(' ')[0])
			).to.deep.equal(ids.slice(0, 8).map(String));
			expect(w.cFulfilled.length, 'C paid').to.equal(1);
			expect(endsText(w, from.ends).sort(), 'each end once').to.deep.equal(
				[
					`incoming fulfilled ${hex8(w.p.channelId)}`,
					`outgoing fulfilled ${hex8(w.outLane.id)}`,
					...ids
						.slice(0, 8)
						.flatMap((): string[] => [
							`incoming fulfilled ${hex8(w.lane.id)}`,
							`outgoing fulfilled ${hex8(w.p.channelId)}`
						])
				].sort()
			);
			expect(w.links()).to.deep.equal([]);
			expect(w.rows()).to.deep.equal([]);
			for (const side of [w.B, w.C])
				expect(heldOn(w, side)).to.deep.equal(QUIET);
		});
	});
});
