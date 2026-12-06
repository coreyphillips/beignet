/**
 * #2187 Step 5b1, contract section 13 with v1.1 (MUST-2, NIT-4): the
 * restart rows of a forward from C over the profile through B toward the
 * stand-in plain final lane G (helpers/asset-payments-forward.ts,
 * `outLane`), part two.
 *
 * - R4: the host stops B and throws: at the first channel:restore-ready
 *   the add is dispatched again, the row's ask stands, the host is asked
 *   again, G's adds 1.
 * - R5: a stop right after the decision to fail is written: at the first
 *   channel:restore-ready C's HTLC is failed, the host asked once in all.
 * - R6 guard (green at base; control: I4): the host throws, the fail is
 *   admitted, the ack's append fails, a crash: at start the add is
 *   skipped, no second ask, one fail.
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
	cRowOf,
	profileForwardWorld,
	stopProfileB,
	type IProfileForwardWorld
} from './helpers/asset-payments-forward';

const TCF = 0x1000 | 7;
const hex8 = (b: Buffer): string => b.toString('hex').slice(0, 8);
const failsOf = (w: IProfileForwardWorld, id: bigint): number =>
	pendingOf(w.B.store, w.p.id).filter((c) => c === `fail ${id}`).length;

describe('Routed asset payments: forwards in over a channel of the private splice profile, restarts (#2187 Step 5b1, section 13 with v1.1, R4 to R6)', function () {
	this.timeout(60000);
	withAssetOpens();
	const s = scratch('asset-payments-forward-in-restart-2-');
	afterEach(() => s.release());

	it("R4 (v1.1 MUST-2). B's prepareForward sets the dead flag and throws, a crash: at the first channel:restore-ready the add is dispatched again, the row's ask stands, the host is asked again, G's adds 1", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5, outLane: true });
			const stop = stopProfileB(w);
			w.answer.terms = (): unknown => {
				stop.dead.value = true;
				throw new Error('host down');
			};
			const add = w.cAdd({ scid: w.outLane.alias, preimage: preimageOf(95) });
			await w.settle();
			expect(w.asks.length).to.equal(1);
			expect(stop.dead.value).to.equal(true);
			expect(failsOf(w, add.id)).to.equal(0);
			expect(cRowOf(w, add.id)?.ask).to.not.equal(undefined);
			stop.lift();
			w.answer.terms = (r): unknown => w.terms(r);
			await w.crash();
			expect(w.asks.length).to.equal(2);
			expect(cRowOf(w, add.id)?.ask).to.deep.equal({
				shortChannelId: w.outLane.alias.toString('hex'),
				amountToForwardMsat: '5000'
			});
			expect(w.outLane.adds.length).to.equal(1);
			expect(w.links()).to.deep.equal([
				`offered-0 <- ${hex8(w.p.channelId)}:${add.id}`
			]);
			expect(w.cFailed).to.deep.equal([]);
			w.close();
		});
	});

	it("R5 (v1.1 MUST-2). a stop right after the decision to fail is written (a throwing host): at the first channel:restore-ready C's HTLC is failed, the host asked once in all", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5, outLane: true });
			const stop = stopProfileB(w, {
				row: (r) =>
					(r.in as { decision?: string } | undefined)?.decision === 'fail'
			});
			w.answer.terms = (): unknown => {
				throw new Error('host down');
			};
			const add = w.cAdd({ scid: w.outLane.alias, preimage: preimageOf(96) });
			await w.settle();
			expect(stop.dead.value).to.equal(true);
			expect(w.asks.length).to.equal(1);
			expect(failsOf(w, add.id)).to.equal(0);
			expect(
				(cRowOf(w, add.id)?.in as { decision?: string } | undefined)?.decision
			).to.equal('fail');
			stop.lift();
			await w.crash();
			await w.settle();
			expect(w.asks.length).to.equal(1);
			expect(w.cFailed).to.deep.equal([`${add.id} origin 0 code ${TCF}`]);
			expect(w.outLane.adds).to.deep.equal([]);
			w.close();
		});
	});

	it("R6 guard (green at base; control: I4). the host throws, the fail admitted, the ack's append fails, a crash: at start the add is skipped, no second ask, one fail", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5, outLane: true });
			w.answer.terms = (): unknown => {
				throw new Error('host down');
			};
			const store = w.B.store as unknown as Record<
				string,
				(...a: unknown[]) => unknown
			>;
			const append = store.appendAssetSpliceEvent.bind(w.B.store);
			let thrown = 0;
			store.appendAssetSpliceEvent = (
				id: unknown,
				...a: unknown[]
			): unknown => {
				const r = a[1] as
					| { kind?: string; stream?: string; closed?: number }
					| undefined;
				if (
					id === w.p.id &&
					r?.kind === 'asset-update-delivered' &&
					r.stream === undefined &&
					r.closed === undefined
				) {
					thrown++;
					throw new Error('stop');
				}
				return append(id, ...a);
			};
			const add = w.cAdd({ scid: w.outLane.alias, preimage: preimageOf(97) });
			await w.settle();
			expect(thrown).to.be.greaterThan(0);
			expect(w.cFailed.length).to.be.at.most(1);
			const asked = w.asks.length;
			const valued = w.pair.asked[w.B.side].length;
			expect(asked).to.be.at.most(1);
			delete store.appendAssetSpliceEvent;
			await w.crash();
			await w.settle();
			expect(w.asks.length).to.equal(asked);
			expect(w.pair.asked[w.B.side].length).to.equal(valued);
			expect(w.cFailed).to.deep.equal([`${add.id} origin 0 code ${TCF}`]);
			await w.block();
			expect(w.cFailed.length).to.equal(1);
			w.close();
		});
	});
});
