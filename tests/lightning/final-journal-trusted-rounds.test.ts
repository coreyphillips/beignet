/**
 * #2338 in payment rounds: every reader of a round (the update batch, the
 * funding info, the history, the outbox, the transport) reads the asset
 * splice journal through the reader, and after a warm read on each side a
 * fee, an add and a fulfil round parse each record once, on the side that
 * appended it, and select only rows past the prefix the side trusts. The
 * number of reads is the round's own, unchanged (#2187 section 9 pins it).
 *
 * Red on the base, where every read selects and parses the whole journal.
 */
import { expect } from 'chai';
import sinon from 'sinon';
import { FinalDeviceJournal } from '../../src/lightning/storage/final-device-journal';
import {
	fee,
	fulfil,
	v2Add,
	withPaymentsSwitch
} from './helpers/asset-payments-round';
import {
	outboxWorld,
	type IOutboxWorld
} from './helpers/asset-payments-outbox';
import { readCounter } from './helpers/journal-read-counts';

describe('Payment rounds read the journal by what is new (#2338)', function () {
	this.timeout(120000);
	afterEach(() => sinon.restore());

	for (const generation of [5, 6] as const)
		it(`R4 (generation ${generation}). a fee, an add and a fulfil round select and parse each record once, on the side that appended it, in the round's own reads (red)`, async () => {
			let w: IOutboxWorld | undefined;
			try {
				await withPaymentsSwitch(async (): Promise<void> => {
					w = await outboxWorld({
						generation,
						payments: [true, true],
						outcomes: true
					});
					const world = w;
					world.deliver(0);
					world.deliver(1);
					await world.drain();
					const counters = [0, 1].map((i) => readCounter(world.store(i)));
					const reads = sinon.spy(FinalDeviceJournal.prototype, 'read');
					// A warm read on each side.
					for (const i of [0, 1])
						world.store(i).readAssetSpliceJournal(world.id);
					const seen: string[] = [];
					const round = async (
						name: string,
						run: () => Promise<void>
					): Promise<void> => {
						const before = [0, 1].map((i): number => world.journal(i).length);
						for (const c of counters) c.take();
						const r = reads.callCount;
						await run();
						await world.drain();
						// The reads below take in the round's last records.
						const after = [0, 1].map((i): number => world.journal(i).length);
						const took = counters.map((c) => c.take());
						// Parses are counted in the process, so either counter's.
						seen.push(
							`${name}: appended ${after[0] - before[0]} and ${
								after[1] - before[1]
							}, parsed ${took[0].parsed}, selected ${took[0].selected} and ${
								took[1].selected
							}, ${reads.callCount - r} reads`
						);
					};
					await round('fee', async (): Promise<void> => {
						expect(await world.pay(0, [fee(1500)])).to.equal('resolved');
					});
					const id = world.nextId(1);
					await round('add', async (): Promise<void> => {
						expect(
							world.admit(
								1,
								v2Add(id, 900, undefined, { amountMsat: 1_000_000n }),
								id
							).ok
						).to.equal(true);
					});
					await round('fulfil', async (): Promise<void> => {
						expect(world.admit(0, fulfil(id, 900)).ok).to.equal(true);
					});
					expect(world.errors).to.deep.equal([[], []]);
					// Each side selects and parses the records it appended, once; the
					// reads are the round's own, both sides together. With #2334 the fee
					// round also appends the channel's two bundle events on each side, and
					// each round's two named writes (peer exits, secured) read once each.
					// The history reads only what follows its last head, no whole journal.
					// One read on each side is the look for rounds to close.
					expect(seen).to.deep.equal([
						'fee: appended 15 and 15, parsed 30, selected 15 and 15, 600 reads',
						'add: appended 14 and 14, parsed 28, selected 14 and 14, 636 reads',
						'fulfil: appended 15 and 15, parsed 30, selected 15 and 15, 631 reads'
					]);
					// With nothing appended since, a read on each side selects and
					// parses nothing.
					for (const c of counters) c.take();
					for (const i of [0, 1])
						world.store(i).readAssetSpliceJournal(world.id);
					expect(counters.map((c) => c.take())).to.deep.equal([
						{ selected: 0, parsed: 0 },
						{ selected: 0, parsed: 0 }
					]);
				});
			} finally {
				w?.close();
			}
		});
});
