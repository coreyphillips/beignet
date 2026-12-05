/**
 * #2187 Step 4a, contract section 17 with v1.1: the host's outcome stream
 * on transports (helpers/asset-payments-outbox.ts): its eight refusals a
 * pass with the rotation, and its block retry. Apart from
 * asset-payments-view.test.ts so each file runs under about 60 s alone
 * (v1.1 SHOULD-4).
 *
 * - U2 (5): eight refusals a pass, and the next pass behind them.
 * - U3 (5): one queued block pass per channel.
 *
 * Texts are literals. Mutants are listed in the worker's mutants log (the
 * worker's mutants-<head>.log names each).
 */
import { expect } from 'chai';
import {
	fulfil,
	v2Add,
	withPaymentsSwitch
} from './helpers/asset-payments-round';
import {
	outboxWorld,
	type IOutboxWorld
} from './helpers/asset-payments-outbox';
import { channelViewOf } from './helpers/asset-payments-node';
import type { AssetUpdateChange } from '../../src/lightning/channel/asset-splice-update-provider';

const T13 = 'Error: Asset HTLC outcome not taken by the host: host down';
const add = (id: bigint, n: number): AssetUpdateChange =>
	v2Add(id, n, undefined, { amountMsat: 1_000_000n });
/** Side `from` admits `changes` (adds at their own ids). */
function admitAll(
	w: IOutboxWorld,
	from: number,
	changes: AssetUpdateChange[]
): void {
	for (const c of changes)
		expect(
			w.admit(from, c, c.kind === 'add' ? c.htlc.id : undefined)
		).to.deep.equal({ ok: true });
}

describe("Routed asset payments: the host's outcome stream (#2187 Step 4a, section 17, U2 and U3)", function () {
	this.timeout(60000);
	let w: IOutboxWorld | undefined;
	afterEach(() => {
		w?.close();
		w = undefined;
	});

	it('U2 (5). a host that throws on every outcome, with 12 owed: one pass offers it 8 and reports T13 once; the next pass begins at the ninth and goes round; once it returns, all 12 are acked', async () => {
		await withPaymentsSwitch(async () => {
			w = await outboxWorld({ payments: [true, true], outcomes: true });
			const ids = Array.from({ length: 12 }, (_, k) => BigInt(k));
			admitAll(
				w,
				0,
				ids.map((k) => add(k, 10 + Number(k)))
			);
			await w.drain();
			expect(w.queued(0)).to.deep.equal([]);
			w.outcomesDown[0] = true;
			const mark = w.errors[0].length;
			admitAll(
				w,
				1,
				ids.map((k) => fulfil(k, 10 + Number(k)))
			);
			await w.drain();
			const order = (from: number): string[] =>
				w!.tried[0].slice(from).map((t) => t.split(' ')[2]);
			expect(order(0)).to.deep.equal(['0', '1', '2', '3', '4', '5', '6', '7']);
			expect(w.errors[0].slice(mark).filter((e) => e === T13)).to.have.length(
				1
			);
			w.block(0);
			await w.drain();
			expect(order(8)).to.deep.equal([
				'8',
				'9',
				'10',
				'11',
				'0',
				'1',
				'2',
				'3'
			]);
			expect(w.errors[0].slice(mark).filter((e) => e === T13)).to.have.length(
				2
			);
			w.outcomesDown[0] = false;
			w.block(0);
			await w.drain();
			expect(order(16)).to.deep.equal([
				'4',
				'5',
				'6',
				'7',
				'8',
				'9',
				'10',
				'11',
				'0',
				'1',
				'2',
				'3'
			]);
			expect(w.outcomes[0]).to.have.length(12);
			expect(channelViewOf(w.store(0), w.id).outcomes).to.equal(0);
		});
	});

	it('U3 (5). three blocks with a delivery unacked, before the queue runs, queue one round pass', async () => {
		await withPaymentsSwitch(async () => {
			w = await outboxWorld({ payments: [true, true], outcomes: true });
			admitAll(w, 0, [add(0n, 1)]);
			await w.drain();
			w.outcomesDown[0] = true;
			admitAll(w, 1, [fulfil(0n, 1)]);
			await w.drain();
			expect(w.tried[0]).to.have.length(1);
			w.block(0);
			w.block(0);
			w.block(0);
			await w.drain();
			expect(w.tried[0]).to.have.length(2);
			w.outcomesDown[0] = false;
			w.block(0);
			await w.drain();
			expect(w.tried[0]).to.have.length(3);
			expect(w.outcomes[0]).to.have.length(1);
		});
	});
});
