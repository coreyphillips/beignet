/**
 * #2187 Step 3b2: pins for the mutants of the delivery's guards that the
 * cases of section 15 leave alive (the worker's mutants-<head>.log names
 * each), between two update transports with an outbox port each
 * (helpers/asset-payments-outbox.ts) and between two channel managers,
 * generation 5 and 6.
 *
 * - The host stream's start at a round's end owes that round's removal.
 * - The profile twin of finalReceivedHtlc reads the peer's add, with its
 *   host record, not this side's add of the same id.
 * - A pass that cannot write its ack reports it, and the next block
 *   delivers again.
 * - Once everything left unacked is delivered, a block reads nothing for
 *   the channel.
 * - With the switch off, a conversion's check reads the journal as at 3b1.
 * - A peer's fulfil is delivered as a replay of the final branch's event.
 * - A delivery start from an earlier era delivers from above the asset
 *   era's seed.
 * - A payment consumer that writes inside its delivery: each ack reads the
 *   head just before it (v1.1 SHOULD-4 (a)).
 * - A round's end pass that fails before it writes the start leaves the
 *   next pass to start at that round (v1.1 MUST-7).
 */
import { expect } from 'chai';
import sinon from 'sinon';
import {
	fail,
	fulfil,
	hashOf,
	onionOf,
	preimageOf,
	recordOf,
	v2Add,
	withPaymentsSwitch,
	type IAddOptions
} from './helpers/asset-payments-round';
import {
	outboxWorld,
	type IOutboxWorld
} from './helpers/asset-payments-outbox';
import {
	deliveryEvents,
	deliveryRecordsOf,
	receivedHtlcOf
} from './helpers/asset-payments-delivery';
import { scratch } from './helpers/channel-type-pairs';
import {
	conversionPair,
	type IConversionPair
} from './helpers/conversion-managers';
import { settleLong } from './helpers/conversion-two-exits';
import { adoptBoth, lockRun } from './helpers/conversion-lock';
import { assetUpdateHistory } from '../../src/lightning/storage/asset-update-history';
import { nextIdOf, profileAdd } from './helpers/asset-payments-outbox';
import { finalBranchReaders } from '../../src/lightning/storage/final-branch-readers';
import type { AssetUpdateChange } from '../../src/lightning/channel/asset-splice-update-provider';
import type { SqliteStorage } from '../../src/lightning/storage/sqlite-storage';

const hex8 = (b: Buffer): string => b.toString('hex').slice(0, 8);
const add = (
	id: bigint,
	n: number,
	record?: Buffer,
	options: IAddOptions = {}
): AssetUpdateChange =>
	v2Add(id, n, record, { amountMsat: 1_000_000n, ...options });
async function round(
	w: IOutboxWorld,
	from: number,
	changes: AssetUpdateChange[]
): Promise<void> {
	for (const c of changes)
		expect(
			w.admit(from, c, c.kind === 'add' ? c.htlc.id : undefined)
		).to.deep.equal({ ok: true });
	await w.drain();
	expect(w.queued(from)).to.deep.equal([]);
}
/** Count side i's whole-journal reads while `run` goes. */
async function readsOf(
	store: SqliteStorage,
	run: () => Promise<void>
): Promise<number> {
	const read = store.readAssetSpliceJournal.bind(store);
	let reads = 0;
	const stub = sinon.stub(store, 'readAssetSpliceJournal').callsFake(((
		id: string
	) => {
		reads++;
		return read(id);
	}) as typeof store.readAssetSpliceJournal);
	try {
		await run();
	} finally {
		stub.restore();
	}
	return reads;
}
function declare(p: IConversionPair): void {
	for (const h of p.dualFunding)
		(
			h as unknown as { assetSplicePaymentsVersion?: number }
		).assetSplicePaymentsVersion = 1;
}

describe('Routed asset payments: pins of the delivery (#2187 Step 3b2)', function () {
	this.timeout(150000);
	const s = scratch('asset-payments-delivery-pins-');
	after(() => s.release());
	let w: IOutboxWorld | undefined;
	afterEach(() => {
		sinon.restore();
		w?.close();
		w = undefined;
	});

	it("the host stream's start written at a round's end owes that round's removal", async () => {
		await withPaymentsSwitch(async () => {
			w = await outboxWorld({ payments: [true, true], outcomes: true });
			// Side 0 runs no pass before its own fulfil's round ends.
			w.enabled[0] = false;
			expect(await w.pay(1, [add(0n, 100)])).to.equal('resolved');
			await w.drain();
			w.enabled[0] = true;
			await round(w, 0, [fulfil(0n, 100)]);
			expect(deliveryRecordsOf(w.store(0), w.id)).to.deep.equal([
				'start 2',
				'start 2 outcomes',
				'ack 2/0 outcomes'
			]);
			expect(w.outcomes[0]).to.deep.equal([
				`fulfilled RECEIVED 0 3 ${hex8(hashOf(100))}`
			]);
		});
	});

	it("receivedHtlc reads the peer's add of that id, with its host record, and not this side's own add of the same id", async () => {
		await withPaymentsSwitch(async () => {
			w = await outboxWorld({ payments: [true, true] });
			await round(w, 1, [add(0n, 100, recordOf(5))]);
			await round(w, 0, [add(0n, 1, recordOf(9))]);
			const r = receivedHtlcOf(w.store(0), w.id, 0n)!;
			expect(r.onion?.equals(onionOf(100))).to.equal(true);
			expect(r.hostRecord?.equals(recordOf(5))).to.equal(true);
			expect(r.paymentHash.equals(hashOf(100))).to.equal(true);
		});
	});

	it('a payment consumer that fails each forward inside its delivery: every ack reads the head just before it, so the round is acked with no later pass (v1.1 SHOULD-4 (a))', async () => {
		await withPaymentsSwitch(async () => {
			w = await outboxWorld({ payments: [true, true] });
			const port = (
				w.sides[0] as unknown as {
					payments: { deliver(id: string, d: Record<string, unknown>): void };
				}
			).payments;
			const deliver = port.deliver.bind(port);
			const admitted: string[] = [];
			port.deliver = (id: string, d: Record<string, unknown>): void => {
				deliver(id, d);
				if (d.kind === 'forwarded')
					admitted.push(JSON.stringify(w!.admit(0, fail(d.htlcId as bigint))));
			};
			await round(w, 1, [add(0n, 100), add(1n, 101)]);
			expect(admitted).to.deep.equal(['{"ok":true}', '{"ok":true}']);
			expect(w.rounds[0]).to.have.length(2);
			expect(deliveryRecordsOf(w.store(0), w.id)).to.deep.equal([
				'start 1',
				'ack 1/0',
				'ack 1/1'
			]);
			expect(w.errors[0]).to.deep.equal([]);
		});
	});

	it('a pass whose ack cannot be written reports it, and the next block delivers again and acks', async () => {
		await withPaymentsSwitch(async () => {
			w = await outboxWorld({ payments: [true, true] });
			const store = w.store(0);
			const append = store.appendAssetSpliceEvent.bind(
				store
			) as SqliteStorage['appendAssetSpliceEvent'];
			let once = true;
			sinon.stub(store, 'appendAssetSpliceEvent').callsFake(((
				id: string,
				head: never,
				e: { kind: string; closed?: number }
			) => {
				if (once && e.kind === 'asset-update-delivered') {
					once = false;
					throw new Error('ack write failed');
				}
				return append(id, head, e);
			}) as unknown as SqliteStorage['appendAssetSpliceEvent']);
			await round(w, 1, [add(0n, 100)]);
			expect(w.errors[0]).to.include('Error: ack write failed');
			expect(deliveryRecordsOf(store, w.id)).to.deep.equal(['start 1']);
			w.block(0);
			await w.drain();
			expect(w.rounds[0]).to.have.length(2);
			expect(deliveryRecordsOf(store, w.id)).to.deep.equal([
				'start 1',
				'ack 1/0'
			]);
		});
	});

	it("a round's end pass that fails before it writes the start: the next pass starts at that round, so the next round's end delivers both (v1.1 MUST-7)", async () => {
		await withPaymentsSwitch(async () => {
			w = await outboxWorld({ payments: [true, true] });
			const store = w.store(0);
			const append = store.appendAssetSpliceEvent.bind(
				store
			) as SqliteStorage['appendAssetSpliceEvent'];
			const read = store.readAssetSpliceJournal.bind(store);
			let armed = false,
				fired = false;
			sinon.stub(store, 'appendAssetSpliceEvent').callsFake(((
				id: string,
				head: never,
				e: { kind: string; stage?: string }
			) => {
				const r = append(id, head, e);
				// The first round is irrevocable here: the next read, its end's
				// pass before any start, fails once.
				if (
					!fired &&
					e.kind === 'asset-update-stage' &&
					e.stage === 'peer-revoke'
				)
					armed = true;
				return r;
			}) as unknown as SqliteStorage['appendAssetSpliceEvent']);
			sinon.stub(store, 'readAssetSpliceJournal').callsFake(((id: string) => {
				if (armed) {
					armed = false;
					fired = true;
					throw new Error('disk I/O error');
				}
				return read(id);
			}) as typeof store.readAssetSpliceJournal);
			await round(w, 1, [add(0n, 100)]);
			expect(w.errors[0]).to.deep.equal(['Error: disk I/O error']);
			expect(deliveryRecordsOf(store, w.id)).to.deep.equal([]);
			await round(w, 1, [add(1n, 101)]);
			expect(w.rounds[0]).to.deep.equal([
				`forwarded 0 1000000 ${hex8(hashOf(100))}`,
				`forwarded 1 1000000 ${hex8(hashOf(101))}`
			]);
			expect(deliveryRecordsOf(store, w.id)).to.deep.equal([
				'start 1',
				'ack 1/0',
				'ack 2/0'
			]);
		});
	});

	it('once everything left unacked is delivered, a block reads nothing for the channel', async () => {
		await withPaymentsSwitch(async () => {
			w = await outboxWorld({ payments: [true, true], outcomes: true });
			await round(w, 1, [add(0n, 100)]);
			// The host is down for the fulfil's outcome, then back at a block.
			w.outcomesDown[0] = true;
			await round(w, 0, [fulfil(0n, 100)]);
			expect(w.outcomes[0]).to.deep.equal([]);
			w.outcomesDown[0] = false;
			w.block(0);
			await w.drain();
			expect(w.outcomes[0]).to.have.length(1);
			const reads = await readsOf(w.store(0), async (): Promise<void> => {
				w!.block(0);
				await w!.drain();
			});
			expect(reads).to.equal(0);
		});
	});

	it("with the switch off, a conversion's check on an asset era reads the journal as at 3b1", async () => {
		const p = await conversionPair(s, 'asset', {
			generations: [6, 6],
			payments: true
		});
		declare(p);
		for (const i of [0, 1] as const) {
			const reads = await readsOf(p.stores[i], async (): Promise<void> => {
				finalBranchReaders(p.stores[i])!.assetConversionParent(p.id);
			});
			// 3b1's count, measured at 4a00e215 in the same world.
			expect(reads).to.equal(13);
		}
	});

	it("a peer's fulfil is delivered as the final branch's: htlc:fulfilled with replay true, after its preimage", async () => {
		await withPaymentsSwitch(async () => {
			const p = await conversionPair(s, 'asset', {
				generations: [5, 5],
				payments: true
			});
			declare(p);
			const O = p.opener,
				A = (1 - O) as 0 | 1;
			const seen: string[] = [];
			(
				p.managers[O] as unknown as {
					on(e: string, f: (...a: unknown[]) => void): void;
				}
			).on('htlc:fulfilled', (_c, id, preimage, replay): void => {
				seen.push(
					`${String(id)} ${hex8(preimage as Buffer)} ${String(replay)}`
				);
			});
			const tip = (p.managers[O] as unknown as { _currentBlockHeight: number })
				._currentBlockHeight;
			const id = nextIdOf(p.stores[O], p.id);
			expect(
				profileAdd(p.managers[O], p.channelId, id, 7, { cltvExpiry: tip + 400 })
			).to.deep.equal({ ok: true, actions: [] });
			await settleLong(p);
			expect(
				p.managers[A].fulfillHtlc(p.channelId, id, preimageOf(7))
			).to.deep.equal({ ok: true, actions: [] });
			await settleLong(p);
			expect(seen).to.deep.equal([`${id} ${hex8(preimageOf(7))} true`]);
		});
	});

	it("a delivery start from an earlier era, below the asset era's seed, delivers from above the seed", async () => {
		await withPaymentsSwitch(async () => {
			// Plain update rounds before the conversion put the era's seed
			// above 0.
			const r = await lockRun(s, 'plain', { payments: true, rounds: 2 });
			await adoptBoth(r);
			const p = r.p;
			declare(p);
			const O = p.opener,
				A = (1 - O) as 0 | 1;
			// The era's seed carries both revocations, as a round does.
			const history = assetUpdateHistory(p.stores[O], p.id);
			const seed = history.seedHeight!;
			expect(seed >= 1n).to.equal(true);
			expect(history.stages.has(seed + '/local-revoke')).to.equal(true);
			expect(history.stages.has(seed + '/peer-revoke')).to.equal(true);
			// A start written in an earlier asset era of the channel.
			p.stores[O].appendAssetSpliceEvent(
				p.id,
				p.stores[O].readAssetSpliceJournal(p.id),
				{ kind: 'asset-update-delivery-start', height: '1' }
			);
			const events: string[] = [];
			deliveryEvents(p.managers[O], events);
			const tip = (p.managers[A] as unknown as { _currentBlockHeight: number })
				._currentBlockHeight;
			const id = nextIdOf(p.stores[A], p.id);
			expect(
				profileAdd(p.managers[A], p.channelId, id, 8, { cltvExpiry: tip + 400 })
			).to.deep.equal({ ok: true, actions: [] });
			await settleLong(p);
			expect(events).to.deep.equal([
				`forwarded ${id} 1000000 ${hex8(hashOf(8))}`
			]);
			expect(
				p.errors[O].filter((e) => e.includes('Inconsistent'))
			).to.deep.equal([]);
		});
	});
});
