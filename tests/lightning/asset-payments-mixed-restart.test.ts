/**
 * #2187 Step 7, contract section 9 with v1.1 (7a): overlay in (E to B),
 * profile out (B to C), B stopped at each write and crashed, then C and E
 * reconnected (helpers/asset-payments-mixed.ts). The forward settles
 * once: C paid once, E COMPLETED, one history row, each end once.
 *
 * - at the row's out (stopProfileB row), at the link (stopB link), at the
 *   outbox add (stopB add; 5 and 6), and with C's fulfil delivered before
 *   the overlay settle (stopProfileB commit with payment_preimage).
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
}[] = [
	{
		name: "at the row's out",
		generations: [5],
		stop: (m) => stopProfileB(m.w, { row: (r): boolean => r.out !== undefined })
	},
	{ name: 'at the link', generations: [5], stop: (m) => stopB(m.w, 'link') },
	{
		name: 'at the outbox add',
		generations: [5, 6],
		stop: (m) => stopB(m.w, 'add')
	},
	{
		name: "with C's fulfil delivered, before the overlay settle",
		generations: [5],
		stop: (m) =>
			stopProfileB(m.w, {
				commit: (types): boolean => types.includes('payment_preimage')
			})
	}
];

describe('Routed asset payments: overlay in, profile out, B crashed at each write (#2187 Step 7, section 9 with v1.1)', function () {
	this.timeout(120000);
	withAssetOpens();
	withAssetForwards();
	const s = scratch('asset-payments-mixed-restart-');
	afterEach(() => s.release());

	for (const c of CASES)
		for (const generation of c.generations)
			it(`stopped ${c.name} (${generation}): after the crash the forward settles once, C paid once, E COMPLETED, one history row, each end once`, async () => {
				await withPaymentsSwitch(async () => {
					const m = await mixedWorld(s, { generation });
					const { w } = m;
					const stop = c.stop(m);
					const send = m.eSend();
					await m.settle(4);
					expect(stop.dead.value).to.equal(true);
					expect(m.ePayment(send.hash)).to.equal('PENDING');
					stop.lift();
					// As 5a's R1 and R2: the host is down at the start, so an end
					// recorded at the restore and superseded is never heard.
					w.endsDown.value = true;
					m.dropE();
					await w.crash({ connect: false });
					await w.reconnect();
					await m.reconnectE();
					await m.settle(4);
					w.endsDown.value = false;
					await m.block();
					await m.settle(2);
					expect(m.ePayment(send.hash)).to.equal('COMPLETED');
					expect(w.pair.received[w.C.side]).to.deep.equal([hex8(send.hash)]);
					expect(w.history().length).to.equal(1);
					expect(endsText(w).sort()).to.deep.equal([
						`incoming fulfilled ${hex8(m.overlayId)}`,
						`outgoing fulfilled ${hex8(w.p.channelId)}`
					]);
					expect(w.rows()).to.deep.equal([]);
					expect(w.links()).to.deep.equal([]);
					expect(m.overlayHtlcs()).to.deep.equal([]);
					m.close();
				});
			});
});
