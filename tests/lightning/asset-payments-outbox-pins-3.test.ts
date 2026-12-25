/**
 * #2187 Step 3b1: pins for the mutation checks' survivors that a case can
 * kill (the worker's mutants-<head>.log names each), between two update
 * transports with an outbox port each (helpers/asset-payments-outbox.ts),
 * generation 5, side 0 the opener: the pump's gates, closes and stalled
 * rounds.
 */
import { expect } from 'chai';
import sinon from 'sinon';
import {
	PHASE,
	fail,
	fee,
	fulfil,
	v1Add,
	v2Add,
	withPaymentsSwitch,
	type IAddOptions
} from './helpers/asset-payments-round';
import {
	changeText,
	outboxWorld,
	requestExit,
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
const roundAt = (w: IOutboxWorld, i: number, h: number | bigint): string[] =>
	(w.remembered(i, h)?.changes ?? []).map(changeText);

/** Side `from` adds HTLCs `ids` to the other side, committed on both. */
async function adds(
	w: IOutboxWorld,
	from: number,
	ids: bigint[],
	options: IAddOptions = {}
): Promise<void> {
	for (const id of ids) {
		expect(
			w.admit(from, add(id, 100 * (from + 1) + Number(id), options), id)
		).to.deep.equal({ ok: true });
		await w.drain();
	}
	expect(w.queued(from)).to.deep.equal([]);
}

describe('Routed asset payments: pins of the outbox, the pump and its closes (#2187 Step 3b1, the mutation checks)', function () {
	this.timeout(150000);
	let w: IOutboxWorld | undefined;
	afterEach(() => {
		w?.close();
		w = undefined;
	});

	it("off the profile admit refuses with the pair's text and writes nothing", async () => {
		await withPaymentsSwitch(async () => {
			w = await outboxWorld({ payments: [true, true] });
			w.enabled[0] = false;
			const before = w.journal(0).length;
			expect(w.admit(0, add(0n, 1), 0n)).to.deep.equal({
				ok: false,
				error: 'Asset HTLC adds need the payments pair with the peer'
			});
			expect(w.journal(0).length).to.equal(before);
		});
	});

	it('off the profile a version 1 add round reads the journal as at the base: the bar reads it only for version 2 (v1.1 NIT-4)', async () => {
		w = await outboxWorld({ payments: [false, false] });
		w.enabled[0] = w.enabled[1] = false;
		let reads = 0;
		for (const i of [0, 1]) {
			const store = w.store(i);
			const read = store.readAssetSpliceJournal.bind(store);
			store.readAssetSpliceJournal = ((id: string) => {
				reads++;
				return read(id);
			}) as typeof store.readAssetSpliceJournal;
		}
		expect(await w.start(0, [v1Add(0n, 1)])).to.equal('resolved');
		await w.drain();
		// Measured at 99902cac in the same world, with no port there (815),
		// plus six journal reads from `revocation()` checking its stored
		// `local-revoke` before it saves (the revocation replay, #2187 Step 6
		// R1c), plus four from #2339's two named writes (the peer exits and
		// the secured state, which read once each, on each side).
		expect(reads).to.equal(825);
		expect(heads(w)).to.deep.equal([
			'next=2 inProgress=false',
			'next=2 inProgress=false'
		]);
	});

	it("a predicate that throws after admit's write is reported, admit still answers ok, and the add goes at the next trigger (diff review NOTE-2)", async () => {
		await withPaymentsSwitch(async () => {
			w = await outboxWorld({ payments: [true, true] });
			let calls = 0,
				broken = true;
			// The first call is admit's own check; the second is the pump's
			// trigger after the write.
			Object.defineProperty(w.enabled, 0, {
				configurable: true,
				get: (): boolean => {
					calls++;
					if (broken && calls === 2) throw new Error('store gone');
					return true;
				}
			});
			expect(w.admit(0, add(0n, 1), 0n)).to.deep.equal({ ok: true });
			expect(w.errors[0]).to.deep.equal(['Error: store gone']);
			expect(w.queued(0)).to.deep.equal(['add 0']);
			broken = false;
			w.block(0);
			await w.drain();
			expect(w.queued(0)).to.deep.equal([]);
			expect(heads(w)).to.deep.equal([
				'next=2 inProgress=false',
				'next=2 inProgress=false'
			]);
		});
	});

	it('off the profile the start pass closes nothing, though an exit is requested', async () => {
		await withPaymentsSwitch(async () => {
			w = await outboxWorld({ payments: [true, true] });
			w.heights[0] = undefined;
			expect(w.admit(0, add(0n, 1), 0n)).to.deep.equal({ ok: true });
			w.enabled[0] = false;
			requestExit(w.store(0), w.id);
			w.deliver(0);
			await w.drain();
			expect(w.closes(0)).to.deep.equal([]);
			expect(w.queued(0)).to.deep.equal(['add 0']);
		});
	});

	it('a pump step queued while the channel is of the profile forms nothing once it no longer is', async () => {
		await withPaymentsSwitch(async () => {
			w = await outboxWorld({ payments: [true, true] });
			expect(w.admit(0, add(0n, 1), 0n)).to.deep.equal({ ok: true });
			w.enabled[0] = false;
			await w.drain();
			expect(w.records(0, 'asset-update-peer')).to.deep.equal([]);
			expect(w.queued(0)).to.deep.equal(['add 0']);
		});
	});

	it('while the peer is away a pending resolution forms nothing and reports nothing, at its admission and at a block', async () => {
		await withPaymentsSwitch(async () => {
			w = await outboxWorld({ payments: [true, true] });
			await adds(w, 1, [0n]);
			w.away[0] = true;
			expect(w.admit(0, fulfil(0n, 200))).to.deep.equal({ ok: true });
			await w.drain();
			w.block(0);
			await w.drain();
			expect(w.errors[0]).to.deep.equal([]);
			expect(w.queued(0)).to.deep.equal(['fulfill 0']);
		});
	});

	it('a busy funding at formation is not reported, and the round forms once it clears', async () => {
		await withPaymentsSwitch(async () => {
			w = await outboxWorld({ payments: [true, true] });
			await adds(w, 1, [0n]);
			w.heights[0] = undefined;
			expect(w.admit(0, fulfil(0n, 200))).to.deep.equal({ ok: true });
			const store = w.store(0);
			const info = store.loadAssetSpliceFundingInfo.bind(store);
			const stub = sinon
				.stub(store, 'loadAssetSpliceFundingInfo')
				.callsFake((id: string) => ({ ...info(id), reconciliation: true }));
			try {
				w.heights[0] = 600900;
				w.block(0);
				await w.drain();
				expect(w.errors[0]).to.deep.equal([]);
				expect(w.queued(0)).to.deep.equal(['fulfill 0']);
			} finally {
				stub.restore();
			}
			w.block(0);
			await w.drain();
			expect(roundAt(w, 0, 2)).to.deep.equal(['fulfill 0']);
		});
	});

	it('after an exit, a never-offered delivery that threw goes again at the next trigger', async () => {
		await withPaymentsSwitch(async () => {
			w = await outboxWorld({ payments: [true, true] });
			w.heights[0] = undefined;
			expect(w.admit(0, add(0n, 1), 0n)).to.deep.equal({ ok: true });
			requestExit(w.store(0), w.id);
			w.throwNext(0);
			w.block(0);
			await w.drain();
			expect(w.closes(0).map((c) => [c.ids, c.cause])).to.deep.equal([
				[['0'], 'exit']
			]);
			expect(w.acks(0)).to.deep.equal([]);
			w.block(0);
			await w.drain();
			expect(w.deliveries[0]).to.deep.equal([
				{ kind: 'never-offered', htlcId: 0n }
			]);
			expect(w.acks(0)).to.deep.equal([{ closed: 1, index: 0 }]);
		});
	});

	it("an add a standing round of this side carries is not closed within 24 blocks of its expiry while outside the ledger's window", async () => {
		await withPaymentsSwitch(async () => {
			w = await outboxWorld({ payments: [true, true] });
			w.dropPhases(1, PHASE.layout_ack);
			expect(w.admit(0, add(0n, 1, { cltvExpiry: 600930 }), 0n)).to.deep.equal({
				ok: true
			});
			await w.drain();
			expect(roundAt(w, 0, 1)).to.deep.equal(['add 0']);
			w.tips[0] = 600909;
			w.block(0);
			await w.drain();
			expect(w.closes(0)).to.deep.equal([]);
			expect(w.queued(0)).to.deep.equal(['add 0']);
		});
	});

	it("this side's round past its offer is not dropped when its add comes within the ledger's window", async () => {
		await withPaymentsSwitch(async () => {
			w = await outboxWorld({ payments: [true, true] });
			w.dropPhases(1, PHASE.authorization);
			expect(w.admit(0, add(0n, 1, { cltvExpiry: 600925 }), 0n)).to.deep.equal({
				ok: true
			});
			await w.drain();
			expect(w.stages(0, 1)).to.include('offer');
			w.heights[0] = w.heights[1] = 600907;
			w.block(0);
			await w.drain();
			expect(w.closes(0)).to.deep.equal([]);
			expect(w.records(0, 'asset-update-dropped')).to.deep.equal([]);
			expect(w.queued(0)).to.deep.equal(['add 0']);
		});
	});

	it("the acceptor's own round is held by the opener's stalled record until the opener drops it", async () => {
		await withPaymentsSwitch(async () => {
			w = await outboxWorld({ payments: [true, true] });
			w.dropNext(1, (m) => m.phase === PHASE.layout_ack);
			expect(w.admit(0, add(0n, 1, { cltvExpiry: 600925 }), 0n)).to.deep.equal({
				ok: true
			});
			await w.drain();
			expect(w.headText(1)).to.equal('next=1 inProgress=true');
			// The opener's pump is held back, so it does not drop its record.
			w.enabled[0] = false;
			w.heights[0] = w.heights[1] = 600907;
			expect(await w.pay(1, [add(0n, 2)])).to.equal(
				'rejected: Another asset update is awaiting settlement'
			);
		});
	});

	it("this side's own version 1 record is never dropped as stalled: its receiver stages at once", async () => {
		await withPaymentsSwitch(async () => {
			w = await outboxWorld({ payments: [false, false] });
			// Version 1 adds from before the channel was of the profile.
			w.enabled[0] = w.enabled[1] = false;
			expect(
				await w.start(1, [v1Add(0n, 50, { amountMsat: 1_000_000n })])
			).to.equal('resolved');
			await w.drain();
			w.dropNext(1, (m) => m.phase === PHASE.layout_ack);
			expect(
				await w.start(0, [
					v1Add(0n, 1, { amountMsat: 1_000_000n, cltvExpiry: 600925 })
				])
			).to.equal('resolved');
			await w.drain();
			expect(w.remembered(0, 2)?.version).to.equal(1);
			w.enabled[0] = true;
			expect(w.admit(0, fail(0n))).to.deep.equal({ ok: true });
			await w.drain();
			w.heights[0] = w.heights[1] = 600907;
			w.block(0);
			await w.drain();
			expect(w.records(0, 'asset-update-dropped')).to.deep.equal([]);
			expect(w.remembered(0, 2)?.version).to.equal(1);
			expect(w.queued(0)).to.deep.equal(['fail 0']);
		});
	});

	it("the opener's stalled round is replaced at its height first: a fulfil queued after it goes at the next height", async () => {
		await withPaymentsSwitch(async () => {
			w = await outboxWorld({ payments: [true, true] });
			await adds(w, 1, [0n, 1n]);
			w.heights[0] = undefined;
			expect(w.admit(0, fulfil(0n, 200))).to.deep.equal({ ok: true });
			expect(w.admit(0, add(0n, 1, { cltvExpiry: 600925 }), 0n)).to.deep.equal({
				ok: true
			});
			await w.drain();
			w.dropNext(1, (m) => m.phase === PHASE.layout_ack);
			w.heights[0] = 600900;
			w.block(0);
			await w.drain();
			expect(roundAt(w, 0, 3)).to.deep.equal(['fulfill 0', 'add 0']);
			expect(w.admit(0, fulfil(1n, 201))).to.deep.equal({ ok: true });
			await w.drain();
			w.heights[0] = w.heights[1] = 600907;
			w.block(0);
			await w.drain();
			expect(w.records(0, 'asset-update-dropped', 3)).to.have.length(1);
			w.block(0);
			await w.drain();
			expect(roundAt(w, 0, 3)).to.deep.equal(['fulfill 0']);
			expect(roundAt(w, 0, 4)).to.deep.equal(['fulfill 1']);
			expect(heads(w)).to.deep.equal([
				'next=5 inProgress=false',
				'next=5 inProgress=false'
			]);
		});
	});

	it("off the profile the opener's start is still held by the acceptor's stalled record, as before", async () => {
		await withPaymentsSwitch(async () => {
			w = await outboxWorld({ payments: [true, true] });
			w.dropNext(0, (m) => m.phase === PHASE.layout_ack);
			expect(w.admit(1, add(0n, 1, { cltvExpiry: 600925 }), 0n)).to.deep.equal({
				ok: true
			});
			await w.drain();
			w.enabled[0] = w.enabled[1] = false;
			w.heights[0] = w.heights[1] = 600907;
			expect(await w.start(0, [fee(300)])).to.equal(
				'rejected: Another asset update is awaiting settlement'
			);
		});
	});
});
