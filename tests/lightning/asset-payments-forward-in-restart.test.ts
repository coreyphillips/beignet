/**
 * #2187 Step 5b1, contract section 13 with v1.1 (MUST-2, NIT-4): the
 * restart rows of a forward from C over the profile through B toward the
 * stand-in plain final lane G (helpers/asset-payments-forward.ts,
 * `outLane`), part one.
 *
 * - R1 (5, 6): the add forwarded, its ack's append throws, a crash: at
 *   start the add is delivered again and the link guard stops a second
 *   dispatch; the host asked once, G's adds 1; D fulfils; C fulfilled once.
 * - R2: a stop at the profile fulfillHtlc after the preimage: nothing
 *   admitted at start; at the first channel:restore-ready the fulfil, the
 *   link's delete and one history row. Again with a block and no
 *   reconnect: at the first block.
 * - R3: a stop at 'final channel forward settled' with C cut: the owed pass
 *   reads resolved 'fulfill', admits nothing new, deletes the link with one
 *   history row; C fulfilled once on its return.
 *
 * Texts are literals. Mutants are listed in the worker's mutants log (the
 * worker's mutants-<head>.log names each).
 */
import { expect } from 'chai';
import { scratch } from './helpers/channel-type-pairs';
import { preimageOf, withPaymentsSwitch } from './helpers/asset-payments-round';
import { pendingOf } from './helpers/asset-payments-outbox';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import {
	profileForwardWorld,
	stopProfileB,
	type IProfileForwardWorld
} from './helpers/asset-payments-forward';

const hex8 = (b: Buffer): string => b.toString('hex').slice(0, 8);
const fulfilsOf = (w: IProfileForwardWorld, id: bigint): number =>
	pendingOf(w.B.store, w.p.id).filter((c) => c === `fulfill ${id}`).length;
const receivedOf = (w: IProfileForwardWorld, id: bigint): number =>
	w.logs.filter(
		(l) =>
			l.action === 'received' &&
			l.data.channelId === w.p.id &&
			l.data.htlcId === String(id)
	).length;

/** B's store throws for the payment stream's acks while `armed`. */
function failAcks(w: IProfileForwardWorld): {
	armed: boolean;
	thrown: number;
	lift(): void;
} {
	const store = w.B.store as unknown as Record<
		string,
		(...a: unknown[]) => unknown
	>;
	const append = store.appendAssetSpliceEvent.bind(w.B.store);
	const state = {
		armed: true,
		thrown: 0,
		lift(): void {
			delete store.appendAssetSpliceEvent;
		}
	};
	store.appendAssetSpliceEvent = (id: unknown, ...a: unknown[]): unknown => {
		const r = a[1] as
			| { kind?: string; stream?: string; closed?: number }
			| undefined;
		if (
			state.armed &&
			id === w.p.id &&
			r?.kind === 'asset-update-delivered' &&
			r.stream === undefined &&
			r.closed === undefined
		) {
			state.thrown++;
			throw new Error('stop');
		}
		return append(id, ...a);
	};
	return state;
}

describe('Routed asset payments: forwards in over a channel of the private splice profile, restarts (#2187 Step 5b1, section 13 with v1.1, R1 to R3)', function () {
	this.timeout(60000);
	withAssetOpens();
	const s = scratch('asset-payments-forward-in-restart-');
	afterEach(() => s.release());

	for (const gen of [5, 6] as const)
		it(`R1 (${gen}). the add forwarded and its ack's append failed, a crash: at start the add is delivered again, the host asked once in all, G's adds 1; D fulfils; C fulfilled once`, async () => {
			await withPaymentsSwitch(async () => {
				const w = await profileForwardWorld(s, {
					generation: gen,
					outLane: true
				});
				const acks = failAcks(w);
				const preimage = preimageOf(91);
				const add = w.cAdd({ scid: w.outLane.alias, preimage });
				await w.settle();
				expect(acks.thrown).to.be.greaterThan(0);
				expect(w.asks.length).to.equal(1);
				expect(w.outLane.adds.length).to.equal(1);
				acks.armed = false;
				acks.lift();
				const delivered = receivedOf(w, add.id);
				await w.crash();
				expect(receivedOf(w, add.id)).to.be.greaterThan(delivered);
				expect(w.asks.length).to.equal(1);
				expect(w.outLane.adds.length).to.equal(1);
				expect(w.links()).to.deep.equal([
					`offered-0 <- ${hex8(w.p.channelId)}:${add.id}`
				]);
				expect(w.outLane.offered.has(0n), 'G offered').to.equal(true);
				w.outLane.fulfil(0n, preimage);
				await w.settle();
				await w.block();
				expect(w.cFulfilled).to.deep.equal([`${add.id} ${hex8(preimage)}`]);
				expect(w.cFailed).to.deep.equal([]);
				expect(w.history().length).to.equal(1);
				w.close();
			});
		});

	it('R2 (v1.1 MUST-2). a stop at the profile fulfillHtlc after the preimage: nothing admitted at start; at the first channel:restore-ready the fulfil, the link deleted with one history row, C fulfilled; again with a block and no reconnect: at the first block', async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5, outLane: true });
			// At the first channel:restore-ready.
			const p1 = preimageOf(92);
			const a = w.cAdd({ scid: w.outLane.alias, preimage: p1 });
			await w.settle();
			let stop = stopProfileB(w, { fulfil: true });
			expect(w.outLane.offered.has(0n), 'G offered').to.equal(true);
			w.outLane.fulfil(0n, p1);
			expect(stop.dead.value).to.equal(true);
			expect(
				w.logs
					.filter((l) => l.action === 'asset_fulfill_not_admitted')
					.map((l) => l.data.error)
			).to.deep.equal(['stop']);
			expect(
				w.B.store.loadPreimage(a.hash.toString('hex'))?.equals(p1)
			).to.equal(true);
			stop.lift();
			// The test chain hands each build its tip's header once onBuilt
			// returns, which runs the block's work: B's block work is held
			// until the reconnect, so that no block runs the owed pass first.
			let atStart = -1;
			let held: { runPerBlockWork?: unknown } = {};
			await w.crash({
				block: false,
				connect: false,
				onBuilt: (built): void => {
					atStart = fulfilsOf(w, a.id);
					held = built as unknown as { runPerBlockWork?: unknown };
					held.runPerBlockWork = (): void => undefined;
				}
			});
			expect(atStart).to.equal(0);
			expect(fulfilsOf(w, a.id)).to.equal(0);
			expect(w.links().length).to.equal(1);
			await w.reconnect();
			await w.settle();
			expect(w.cFulfilled).to.deep.equal([`${a.id} ${hex8(p1)}`]);
			expect(w.links()).to.deep.equal([]);
			expect(w.history().length).to.equal(1);
			// The block work back, and a block: a channel restored at start
			// is dispatched again at a block until it takes fulfils (4b).
			delete held.runPerBlockWork;
			await w.block();
			// At the first block, with no reconnect.
			const p2 = preimageOf(93);
			const b = w.cAdd({ scid: w.outLane.alias, preimage: p2 });
			await w.settle();
			stop = stopProfileB(w, { fulfil: true });
			w.outLane.fulfil(1n, p2);
			expect(stop.dead.value).to.equal(true);
			stop.lift();
			await w.crash({ connect: false });
			expect(fulfilsOf(w, b.id)).to.equal(1);
			expect(w.links()).to.deep.equal([]);
			expect(w.history().length).to.equal(2);
			await w.reconnect();
			await w.settle();
			expect(w.cFulfilled).to.deep.equal([
				`${a.id} ${hex8(p1)}`,
				`${b.id} ${hex8(p2)}`
			]);
			w.close();
		});
	});

	it("R3 (v1.1 MUST-2). a stop at 'final channel forward settled' with C cut: back with a block and no reconnect, the owed pass reads resolved 'fulfill', the outbox holds one fulfil of C's id, the link goes with one history row; C fulfilled once", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5, outLane: true });
			const preimage = preimageOf(94);
			const add = w.cAdd({ scid: w.outLane.alias, preimage });
			await w.settle();
			w.cut();
			const stop = stopProfileB(w, {
				commit: (types) => types.includes('delete_forwarded_htlc')
			});
			expect(w.outLane.offered.has(0n), 'G offered').to.equal(true);
			w.outLane.fulfil(0n, preimage);
			expect(stop.dead.value).to.equal(true);
			expect(fulfilsOf(w, add.id)).to.equal(1);
			stop.lift();
			await w.crash({ connect: false });
			expect(fulfilsOf(w, add.id)).to.equal(1);
			expect(w.links()).to.deep.equal([]);
			expect(w.history().length).to.equal(1);
			await w.reconnect();
			await w.settle();
			expect(w.cFulfilled).to.deep.equal([`${add.id} ${hex8(preimage)}`]);
			await w.block();
			expect(w.cFulfilled.length).to.equal(1);
			expect(w.history().length).to.equal(1);
			w.close();
		});
	});
});
