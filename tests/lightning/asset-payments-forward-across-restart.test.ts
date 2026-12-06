/**
 * #2187 Step 5b2, contract section 11 with v1.1: stops of B with a forward
 * from C over ch1 toward ch2, a second channel of the private splice
 * profile to D, in flight (helpers/asset-payments-forward-across.ts).
 *
 * - R1 (5): the add forwarded over ch2, its delivery's ack not written, a
 *   crash: the add delivered again and stopped by the link guard; the host
 *   asked once in all; D lists one add; C fulfilled once, one history row.
 * - R2 (5a's "Out: the link, before the outbox add", with a profile
 *   inbound): the add over ch2 throws, a crash: the restore drops the link
 *   as never offered; D's link, then C's: the add is dispatched again, the
 *   host asked again, one add over ch2 under the same id; D fulfils; C
 *   fulfilled once; the host hears outgoing fulfilled once, never-offered
 *   never.
 *
 * R3 is in asset-payments-forward-across-restart-2.test.ts, for the file's
 * time.
 *
 * Texts are literals. Mutants are listed in the worker's mutants log (the
 * worker's mutants-<head>.log names each).
 */
import { expect } from 'chai';
import { scratch } from './helpers/channel-type-pairs';
import { preimageOf, withPaymentsSwitch } from './helpers/asset-payments-round';
import { receivedOf } from './helpers/asset-payments-node';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import { cRowOf, stopB } from './helpers/asset-payments-forward';
import {
	acrossWorld,
	endsText,
	failAcks,
	hex8,
	logsOf,
	receivedCount,
	type IAcrossWorld
} from './helpers/asset-payments-forward-across';

const NEVER_OFFERED = 'the outgoing HTLC was never offered';
const storedLinks = (w: IAcrossWorld): string[] =>
	w.B.store.loadAllForwardedHtlcs().map((l) => l.outKey.split(':')[1]);

describe('Routed asset payments: forwards between two channels of the private splice profile, restarts (#2187 Step 5b2, section 11 with v1.1, R1, R2)', function () {
	this.timeout(120000);
	withAssetOpens();
	const s = scratch('asset-payments-forward-across-restart-');
	afterEach(() => s.release());

	it("R1 (5). the add forwarded over ch2 and its delivery's ack not written, a crash: the add delivered again and stopped by the link guard; the host asked once in all; D lists one add; D fulfils; C fulfilled once, one history row", async () => {
		await withPaymentsSwitch(async () => {
			const w = await acrossWorld(s, { generation: 5 });
			const acks = failAcks(w);
			const preimage = preimageOf(91);
			const k = w.second.nextId();
			const add = w.cAdd({ scid: w.second.alias(), preimage });
			await w.settle();
			expect(acks.thrown).to.be.greaterThan(0);
			expect(w.asks.length).to.equal(1);
			expect(receivedOf(w.second.D, w.second.channelId, k)).to.not.equal(
				undefined
			);
			acks.armed = false;
			acks.lift();
			const delivered = receivedCount(w, add.id);
			await w.crash();
			expect(receivedCount(w, add.id)).to.be.greaterThan(delivered);
			expect(w.asks.length).to.equal(1);
			expect(w.second.nextId()).to.equal(k + 1n);
			expect(receivedOf(w.second.D, w.second.channelId, k + 1n)).to.equal(
				undefined
			);
			expect(w.links()).to.deep.equal([
				`offered-${k} <- ${hex8(w.p.channelId)}:${add.id}`
			]);
			expect(w.second.fulfil(k, preimage).ok).to.equal(true);
			await w.settle();
			expect(w.cFulfilled).to.deep.equal([`${add.id} ${hex8(preimage)}`]);
			expect(w.cFailed).to.deep.equal([]);
			expect(w.history().length).to.equal(1);
			w.close();
		});
	});

	it("R2. the add over ch2 throws after the link, a crash: the restore drops the link as never offered; D's link, then C's: the add dispatched again, the host asked again, one add over ch2 under the same id; D fulfils; C fulfilled once; the host hears outgoing fulfilled once and never-offered never", async () => {
		await withPaymentsSwitch(async () => {
			const w = await acrossWorld(s, { generation: 5 });
			const ch2 = w.second.channelId;
			const k = w.second.nextId();
			const stop = stopB(w, 'add', ch2);
			const preimage = preimageOf(92);
			const add = w.cAdd({ scid: w.second.alias(), preimage });
			await w.settle();
			expect(stop.dead.value).to.equal(true);
			expect(w.asks.length).to.equal(1);
			expect(storedLinks(w)).to.deep.equal([`offered-${k}`]);
			expect(receivedOf(w.second.D, ch2, k)).to.equal(undefined);
			stop.lift();
			w.endsDown.value = true;
			const dropped = logsOf(w, 'forward_link_dropped').length;
			await w.crash({ connect: false });
			expect(
				logsOf(w, 'forward_link_dropped')
					.slice(dropped)
					.map((d) => [d.outKey, d.reason])
			).to.deep.equal([[`${w.second.id}:offered-${k}`, NEVER_OFFERED]]);
			expect(storedLinks(w)).to.deep.equal([]);
			expect(cRowOf(w, add.id)?.out?.ended).to.equal('never-offered');
			// D's link, then C's: at ch1's first channel:restore-ready the add
			// is dispatched again.
			await w.second.reconnect();
			expect(w.asks.length).to.equal(1);
			await w.reconnect();
			await w.settle();
			expect(w.asks.length).to.equal(2);
			expect(w.links()).to.deep.equal([
				`offered-${k} <- ${hex8(w.p.channelId)}:${add.id}`
			]);
			expect(w.second.nextId()).to.equal(k + 1n);
			expect(
				receivedOf(w.second.D, ch2, k)?.paymentHash.equals(add.hash)
			).to.equal(true);
			w.endsDown.value = false;
			expect(w.second.fulfil(k, preimage).ok).to.equal(true);
			await w.settle();
			expect(w.cFulfilled).to.deep.equal([`${add.id} ${hex8(preimage)}`]);
			await w.block();
			expect(
				w.ends
					.filter((e) => e.leg === 'outgoing')
					.map((e) => `${String(e.outcome)} ${hex8(e.channelId as Buffer)}`)
			).to.deep.equal([`fulfilled ${hex8(ch2)}`]);
			expect(endsText(w)).to.include(
				`incoming fulfilled ${hex8(w.p.channelId)}`
			);
			expect(w.cFailed).to.deep.equal([]);
			w.close();
		});
	});
});
