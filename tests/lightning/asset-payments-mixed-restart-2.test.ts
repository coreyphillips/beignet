/**
 * #2187 Step 7, contract section 9 with v1.1 (7a): profile in (C to B),
 * overlay out (B to E), B stopped at each write and crashed, then C and E
 * reconnected, E first (helpers/asset-payments-mixed.ts). The forward
 * settles once: C fulfilled once, each end once, and one history row
 * unless the preimage was committed before the stop (see `history`).
 *
 * - at the row's ask, at taken, at the overlay add (stopB add on the
 *   overlay id), after the preimage commit before C's outbox fulfil
 *   (stopProfileB fulfil; 5 and 6), and after the outbox fulfil before the
 *   link's delete (stopProfileB commit with delete_forwarded_htlc).
 *
 * Texts are literals. Mutants are listed in the worker's mutants log.
 */
import { expect } from 'chai';
import { scratch } from './helpers/channel-type-pairs';
import { withPaymentsSwitch } from './helpers/asset-payments-round';
import { withAssetForwards, withAssetOpens } from './helpers/auxiliary-nodes';
import { stopB, stopProfileB } from './helpers/asset-payments-forward';
import { endsText, hex8 } from './helpers/asset-payments-forward-across';
import { mixedWorld, type IMixedWorld } from './helpers/asset-payments-mixed';

type Stop = { dead: { value: boolean }; lift(): void };

const CASES: {
	name: string;
	generations: (5 | 6)[];
	stop: (m: IMixedWorld) => Stop;
	/**
	 * History rows: none once the preimage is committed before the stop, a
	 * named limit (these pins flip when it is fixed). After the preimage
	 * commit, the restart's owed settle (settleForwardsOwedUpstream) runs
	 * while the rebuilt overlay entry is not yet FULFILLED (its channel's
	 * persist follows the upstream settle), and #2098's rule writes no row
	 * for a fulfil settled before its outgoing entry reads FULFILLED, as for
	 * a forward between two overlay channels (buildForwardingEvent). After
	 * the outbox fulfil, C is connected and takes it before the crash, so
	 * the restart drops the link as the incoming HTLC has left (Step 5b1's
	 * rule, whatever the outgoing leg) and no settle reads the entry.
	 */
	history: number;
}[] = [
	{
		name: "at the row's ask",
		generations: [5],
		stop: (m) =>
			stopProfileB(m.w, {
				row: (r): boolean => r.ask !== undefined && r.taken === undefined
			}),
		history: 1
	},
	{
		name: 'at taken',
		generations: [5],
		stop: (m) =>
			stopProfileB(m.w, { row: (r): boolean => r.taken !== undefined }),
		history: 1
	},
	{
		name: 'at the overlay add',
		generations: [5],
		stop: (m) => stopB(m.w, 'add', m.overlayId),
		history: 1
	},
	{
		name: "after the preimage commit, before C's outbox fulfil",
		generations: [5, 6],
		stop: (m) => stopProfileB(m.w, { fulfil: true }),
		history: 0
	},
	{
		name: "after the outbox fulfil, before the link's delete",
		generations: [5],
		stop: (m) =>
			stopProfileB(m.w, {
				commit: (types): boolean => types.includes('delete_forwarded_htlc')
			}),
		history: 0
	}
];

describe('Routed asset payments: profile in, overlay out, B crashed at each write (#2187 Step 7, section 9 with v1.1)', function () {
	this.timeout(120000);
	withAssetOpens();
	withAssetForwards();
	const s = scratch('asset-payments-mixed-restart-2-');
	afterEach(() => s.release());

	for (const c of CASES)
		for (const generation of c.generations)
			it(`stopped ${
				c.name
			} (${generation}): after the crash the forward settles once, C fulfilled once, each end once, ${
				c.history
			} history row${c.history === 1 ? '' : 's'}`, async () => {
				await withPaymentsSwitch(async () => {
					const m = await mixedWorld(s, { generation });
					const { w } = m;
					const stop = c.stop(m);
					const add = m.cToE();
					await m.settle(4);
					expect(stop.dead.value).to.equal(true);
					stop.lift();
					// As 5a's R1 and R2: the host is down at the start, so an end
					// recorded at the restore and superseded is never heard.
					w.endsDown.value = true;
					m.dropE();
					await w.crash({ connect: false });
					// The outgoing peer first, so that C's add replayed finds the
					// overlay channel taking HTLCs.
					await m.reconnectE();
					await w.reconnect();
					await m.settle(4);
					w.endsDown.value = false;
					await m.block();
					await m.settle(2);
					expect(w.cFulfilled.map((f) => f.split(' ')[0])).to.deep.equal([
						String(add.id)
					]);
					expect(w.cFailed).to.deep.equal([]);
					expect(m.ePayment(add.hash)).to.equal('COMPLETED');
					expect(w.history().length).to.equal(c.history);
					expect(endsText(w).sort()).to.deep.equal([
						`incoming fulfilled ${hex8(w.p.channelId)}`,
						`outgoing fulfilled ${hex8(m.overlayId)}`
					]);
					expect(w.rows()).to.deep.equal([]);
					expect(w.links()).to.deep.equal([]);
					expect(m.overlayHtlcs()).to.deep.equal([]);
					m.close();
				});
			});
});
