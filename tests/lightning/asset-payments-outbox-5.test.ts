/**
 * #2187 Step 3b1, contract section 15 with v1.1: when the pump waits,
 * between two update transports with an outbox port each
 * (helpers/asset-payments-outbox.ts), side 0 the opener.
 *
 * - B6: no round while disconnected, unverified, in progress, over an own
 *   standing record of version 1 or 2, or before 3a's replacement.
 * - B7: the pair lost with an add and a fulfil pending (v1.1 MUST-2).
 */
import { expect } from 'chai';
import {
	PHASE,
	fee,
	fulfil,
	v2Add,
	withPaymentsSwitch,
	type IAddOptions
} from './helpers/asset-payments-round';
import {
	changeText,
	outboxWorld,
	type IOutboxWorld
} from './helpers/asset-payments-outbox';
import type { AssetUpdateChange } from '../../src/lightning/channel/asset-splice-update-provider';

const add = (
	id: bigint,
	n: number,
	options: IAddOptions = {}
): AssetUpdateChange =>
	v2Add(id, n, undefined, { amountMsat: 1_000_000n, ...options });
const heads = (w: IOutboxWorld): string[] => [w.headText(0), w.headText(1)];
/** The changes of side 0's standing record at height h. */
const roundAt = (w: IOutboxWorld, h: number | bigint): string[] =>
	(w.remembered(0, h)?.changes ?? []).map(changeText);

/** Side 1 adds peer HTLCs `ids` to side 0, committed on both sides. */
async function peerAdds(
	w: IOutboxWorld,
	ids: bigint[],
	options: IAddOptions = {}
): Promise<void> {
	for (const id of ids) {
		expect(w.admit(1, add(id, 100 + Number(id), options), id)).to.deep.equal({
			ok: true
		});
		await w.drain();
	}
	expect(w.queued(1)).to.deep.equal([]);
}

describe('Routed asset payments: when the pump waits (#2187 Step 3b1, section 15, B6 and B7)', function () {
	this.timeout(150000);
	let w: IOutboxWorld | undefined;
	afterEach(() => {
		w?.close();
		w = undefined;
	});

	describe('B6. no round forms while it cannot run, and each resumes at its trigger', () => {
		it('disconnected (a reestablish), unverified (a block) and with a round in progress (its end)', async () => {
			await withPaymentsSwitch(async () => {
				w = await outboxWorld({ payments: [true, true] });
				await peerAdds(w, [0n, 1n, 2n]);
				// Disconnected: a resolution is admitted, and goes at the
				// reestablish.
				w.away[0] = true;
				expect(w.admit(0, fulfil(0n, 100))).to.deep.equal({ ok: true });
				await w.drain();
				w.block(0);
				await w.drain();
				expect(w.headText(0)).to.equal('next=4 inProgress=false');
				w.away[0] = false;
				w.sides[0].resume(w.peerOf(0), w.id);
				await w.drain();
				expect(roundAt(w, 4)).to.deep.equal(['fulfill 0']);
				// Unverified: goes at the next block.
				w.heights[0] = undefined;
				expect(w.admit(0, fulfil(1n, 101))).to.deep.equal({ ok: true });
				await w.drain();
				expect(w.headText(0)).to.equal('next=5 inProgress=false');
				w.heights[0] = 600900;
				w.block(0);
				await w.drain();
				expect(roundAt(w, 5)).to.deep.equal(['fulfill 1']);
				// In progress: goes at that round's end.
				const started = w.start(0, [fee(300)]);
				expect(w.admit(0, fulfil(2n, 102))).to.deep.equal({ ok: true });
				await w.drain();
				expect(await started).to.equal('resolved');
				expect(roundAt(w, 6)).to.deep.equal(['fee 300']);
				expect(roundAt(w, 7)).to.deep.equal(['fulfill 2']);
				expect(heads(w)).to.deep.equal([
					'next=8 inProgress=false',
					'next=8 inProgress=false'
				]);
			});
		});

		it("over this side's own standing record of version 2 (resent at a block) and of version 1 (replayed at a reestablish), 3a's carried item 9", async () => {
			await withPaymentsSwitch(async () => {
				w = await outboxWorld({ payments: [true, true] });
				await peerAdds(w, [0n, 1n]);
				// Version 2: the peer's ack is lost.
				w.dropNext(1, (m) => m.phase === PHASE.layout_ack);
				const v2 = w.start(0, [fee(300)]);
				await w.drain();
				expect(await v2).to.equal('resolved');
				expect(w.admit(0, fulfil(0n, 100))).to.deep.equal({ ok: true });
				await w.drain();
				expect(w.records(0, 'asset-update-peer', 3)).to.have.length(1);
				expect(w.headText(0)).to.equal('next=3 inProgress=false');
				w.block(0);
				await w.drain();
				expect(roundAt(w, 3)).to.deep.equal(['fee 300']);
				expect(roundAt(w, 4)).to.deep.equal(['fulfill 0']);
				// Version 1, without the pair: no block resends it.
				w.payments[0] = w.payments[1] = false;
				w.dropNext(1, (m) => m.phase === PHASE.layout_ack);
				const v1 = w.start(0, [fee(310)]);
				await w.drain();
				expect(await v1).to.equal('resolved');
				expect(w.admit(0, fulfil(1n, 101))).to.deep.equal({ ok: true });
				await w.drain();
				w.block(0);
				await w.drain();
				expect(w.records(0, 'asset-update-peer', 5)).to.have.length(1);
				expect(w.headText(0)).to.equal('next=5 inProgress=false');
				await w.reconnect();
				expect(roundAt(w, 5)).to.deep.equal(['fee 310']);
				expect(roundAt(w, 6)).to.deep.equal(['fulfill 1']);
				expect(w.remembered(0, 6)?.version).to.equal(1);
				expect(heads(w)).to.deep.equal([
					'next=7 inProgress=false',
					'next=7 inProgress=false'
				]);
			});
		});

		it("before 3a's replacement: the opener's dropped intent is replaced at its height first, and the outbox goes at the next", async () => {
			await withPaymentsSwitch(async () => {
				w = await outboxWorld({ payments: [true, true] });
				await peerAdds(w, [0n]);
				w.dropNext(1, (m) => m.phase === PHASE.layout_ack);
				const v2 = w.start(0, [fee(300)]);
				await w.drain();
				expect(await v2).to.equal('resolved');
				expect(w.admit(0, fulfil(0n, 100))).to.deep.equal({ ok: true });
				await w.drain();
				w.payments[0] = w.payments[1] = false;
				await w.reconnect();
				expect(w.records(0, 'asset-update-dropped', 2)).to.have.length(1);
				expect(roundAt(w, 2)).to.deep.equal(['fee 300']);
				expect(w.remembered(0, 2)?.version).to.equal(1);
				expect(roundAt(w, 3)).to.deep.equal(['fulfill 0']);
				expect(heads(w)).to.deep.equal([
					'next=4 inProgress=false',
					'next=4 inProgress=false'
				]);
			});
		});
	});

	it('B7. with an add and a fulfil pending, the pair is lost at a reconnect: the add closes as dropped and the fulfil commits in a version 1 round (v1.1 MUST-2)', async () => {
		await withPaymentsSwitch(async () => {
			w = await outboxWorld({ payments: [true, true] });
			await peerAdds(w, [0n]);
			w.heights[0] = undefined;
			expect(w.admit(0, add(0n, 1), 0n)).to.deep.equal({ ok: true });
			expect(w.admit(0, fulfil(0n, 100))).to.deep.equal({ ok: true });
			w.heights[0] = 600900;
			w.payments[0] = w.payments[1] = false;
			await w.reconnect();
			expect(w.closes(0)).to.deep.equal([
				{ serial: 1, ids: ['0'], cause: 'dropped', height: '2' }
			]);
			expect(w.deliveries[0]).to.deep.equal([
				{ kind: 'never-offered', htlcId: 0n }
			]);
			expect(roundAt(w, 2)).to.deep.equal(['fulfill 0']);
			expect(w.remembered(0, 2)?.version).to.equal(1);
			expect(heads(w)).to.deep.equal([
				'next=3 inProgress=false',
				'next=3 inProgress=false'
			]);
			expect(w.queued(0)).to.deep.equal([]);
		});
	});
});
