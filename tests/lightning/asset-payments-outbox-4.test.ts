/**
 * #2187 Step 3b1, contract section 15 with v1.1: crossings of the outbox,
 * between two update transports with an outbox port each
 * (helpers/asset-payments-outbox.ts), side 0 the opener.
 *
 * - X1 (5, 6): crossings each way; each id in exactly one round.
 * - X2: the winner's yield, ended by the peer's layout, by one second, or
 *   by a disconnect.
 */
import { expect } from 'chai';
import sinon from 'sinon';
import {
	v2Add,
	withPaymentsSwitch,
	type IAddOptions
} from './helpers/asset-payments-round';
import {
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
/** Side i's own HTLC ids in its committed state. */
const ownCommitted = (w: IOutboxWorld, i: number): string[] =>
	(w.head(i).committed?.htlcs ?? [])
		.filter((h) => h.offeredBy === 'local')
		.map((h) => h.id);
/**
 * Each side's local add ids per committed height, read from the round's
 * standing record (the winner at that height).
 */
function addsByHeight(w: IOutboxWorld, origin: number): string[] {
	const out: string[] = [];
	const next = Number(w.head(origin).nextNumber);
	for (let h = 1; h < next; h++) {
		const r = w.remembered(origin, h);
		if (!r) continue;
		for (const c of r.changes)
			if (
				c.kind === 'add' &&
				c.htlc.offeredBy === (r.entry.origin ? 'local' : 'peer') &&
				r.entry.origin
			)
				out.push(h + ':' + c.htlc.id);
	}
	return out;
}

describe('Routed asset payments: crossings and the yield (#2187 Step 3b1, section 15, X1 and X2)', function () {
	this.timeout(150000);
	let w: IOutboxWorld | undefined;
	let clock: sinon.SinonFakeTimers | undefined;
	afterEach(() => {
		clock?.restore();
		clock = undefined;
		w?.close();
		w = undefined;
	});

	for (const g of [5, 6] as const)
		it(`X1 (generation ${g}). crossings each way: the opener wins, the acceptor's changes commit at the next height under their ids, and each id is in exactly one round`, async () => {
			await withPaymentsSwitch(async () => {
				w = await outboxWorld({ generation: g, payments: [true, true] });
				// The opener's layout first, then the acceptor's first.
				for (const [first, second] of [
					[0, 1],
					[1, 0]
				]) {
					const h = w.head(0).nextNumber;
					for (const i of [first, second])
						expect(
							w.admit(i, add(w.nextId(i), 20 + i), w.nextId(i))
						).to.deep.equal({ ok: true });
					await w.drain();
					expect(w.remembered(0, h)?.entry.origin, 'the opener wins').to.equal(
						true
					);
					expect(w.remembered(1, h + 1n)?.entry.origin).to.equal(true);
					expect(w.queued(0)).to.deep.equal([]);
					expect(w.queued(1)).to.deep.equal([]);
				}
				expect(ownCommitted(w, 0)).to.deep.equal(['0', '1']);
				expect(ownCommitted(w, 1)).to.deep.equal(['0', '1']);
				for (const i of [0, 1]) {
					const ids = addsByHeight(w, i).map((x) => x.split(':')[1]);
					expect(ids, 'side ' + i).to.deep.equal(['0', '1']);
				}
				expect(heads(w)).to.deep.equal([
					'next=5 inProgress=false',
					'next=5 inProgress=false'
				]);
			});
		});

	it("X2. the winner's yield: the opener's pending add waits for the acceptor's next round, or one second, and a disconnect ends it", async () => {
		await withPaymentsSwitch(async () => {
			w = await outboxWorld({ payments: [true, true] });
			clock = sinon.useFakeTimers({
				now: Date.now(),
				toFake: ['setTimeout', 'clearTimeout', 'Date']
			});
			const tick = (): Promise<void> =>
				new Promise<void>((r) => setImmediate(r));
			// 1. The acceptor's crossed add goes next; the opener's later add
			// waits for that round, with no tick of the clock.
			expect(w.admit(0, add(0n, 1), 0n)).to.deep.equal({ ok: true });
			expect(w.admit(1, add(0n, 2), 0n)).to.deep.equal({ ok: true });
			await tick();
			expect(w.admit(0, add(1n, 3), 1n)).to.deep.equal({ ok: true });
			await w.drain();
			expect(w.remembered(0, 1)?.entry.origin).to.equal(true);
			expect(w.remembered(0, 2)?.entry.origin, 'the acceptor at 2').to.equal(
				false
			);
			const third = w.remembered(0, 3);
			expect(third?.entry.origin, 'the opener at 3').to.equal(true);
			expect(
				third?.changes.map((c) => c.kind === 'add' && c.htlc.id)
			).to.deep.equal([1n]);
			expect(heads(w)).to.deep.equal([
				'next=4 inProgress=false',
				'next=4 inProgress=false'
			]);
			// 2. With nothing of the acceptor's to follow, the opener's add
			// waits one second.
			const pay = w.pay(1, [add(1n, 4)]);
			expect(w.admit(0, add(2n, 5), 2n)).to.deep.equal({ ok: true });
			await tick();
			expect(w.admit(0, add(3n, 6), 3n)).to.deep.equal({ ok: true });
			await w.drain();
			expect(await pay).to.equal('resolved');
			expect(heads(w)).to.deep.equal([
				'next=5 inProgress=false',
				'next=5 inProgress=false'
			]);
			expect(w.queued(0)).to.deep.equal(['add 3']);
			clock.tick(999);
			await w.drain();
			expect(w.queued(0)).to.deep.equal(['add 3']);
			clock.tick(1);
			await w.drain();
			expect(w.queued(0)).to.deep.equal([]);
			expect(heads(w)).to.deep.equal([
				'next=6 inProgress=false',
				'next=6 inProgress=false'
			]);
			// 3. A disconnect ends the yield and clears its timer.
			const again = w.pay(1, [add(1n, 7)]);
			expect(w.admit(0, add(4n, 8), 4n)).to.deep.equal({ ok: true });
			await tick();
			expect(w.admit(0, add(5n, 9), 5n)).to.deep.equal({ ok: true });
			await w.drain();
			expect(await again).to.equal('resolved');
			expect(w.queued(0)).to.deep.equal(['add 5']);
			const timers = clock.countTimers();
			expect(timers).to.be.at.least(1);
			w.sides[0].disconnected(w.peerOf(0));
			expect(clock.countTimers()).to.equal(timers - 1);
			await w.reconnect();
			expect(w.queued(0)).to.deep.equal([]);
			expect(heads(w)).to.deep.equal([
				'next=8 inProgress=false',
				'next=8 inProgress=false'
			]);
		});
	});
});
