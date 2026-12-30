/**
 * #2187, the cached journal reader (contract section 15 with v1.1), J10:
 * B4 in a world of two transports with the payments switch on. After a warm
 * read on each side, a fee round, an add round and a fulfil round each
 * decrypt, on each side, exactly the records that round appended there:
 * every record once per open store. Red on e712497a, where every read
 * decrypts the whole journal. B5 is the read-count pins of section 9, which
 * stay as they are.
 */
import { expect } from 'chai';
import sinon from 'sinon';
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
import { counted } from './helpers/final-journal-cache';

describe('The cached journal reader in payment rounds (#2187, J10)', function () {
	this.timeout(120000);
	afterEach(() => sinon.restore());

	for (const generation of [5, 6] as const)
		it(`J10 (generation ${generation}). B4: a fee, an add and a fulfil round each decrypt on each side exactly the records appended there (red)`, async () => {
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
					const counters = [0, 1].map((i) => counted(world.store(i), world.id));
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
						await run();
						await world.drain();
						// These reads take in the round's last records.
						const after = [0, 1].map((i): number => world.journal(i).length);
						const decrypts = counters.map((c): number => c.take().decrypts);
						seen.push(
							`${name}: appended ${after[0] - before[0]} and ${
								after[1] - before[1]
							}, decrypted ${decrypts[0]} and ${decrypts[1]}`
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
					expect(seen).to.deep.equal([
						// #2339: the fee round also appends the channel's two bundle
						// events on each side.
						'fee: appended 15 and 15, decrypted 15 and 15',
						'add: appended 14 and 14, decrypted 14 and 14',
						'fulfil: appended 15 and 15, decrypted 15 and 15'
					]);
				});
			} finally {
				w?.close();
			}
		});
});
