/**
 * #2187 Step 3b2, contract section 15 with v1.1: the two streams of
 * delivery, between two update transports with an outbox port each
 * (helpers/asset-payments-outbox.ts), generation 5, side 0 the opener.
 *
 * - D3: a crash before each ack, for each kind of the payment stream and
 *   for the host stream, delivers that one again once and no other.
 * - D7: outcomes for removals both ways; a host that throws: T13 once a
 *   pass, retried, and the payment stream goes on; above 1,000 outcomes not
 *   taken an add answers T8.
 * - D9: the peer loses the pair with an HTLC in flight: its version 1
 *   fulfil is delivered.
 * - NIT-6: a host without onHtlcResolved gets no outcome record and no
 *   count (v1.1 NIT-6).
 * - SHOULD-7: the pass reads each round's intent from its stage in its one
 *   history read, so its journal reads do not grow with the rounds.
 */
import { expect } from 'chai';
import sinon from 'sinon';
import {
	fail,
	fulfil,
	hashOf,
	malformed,
	preimageOf,
	v2Add,
	withPaymentsSwitch,
	type IAddOptions
} from './helpers/asset-payments-round';
import {
	outboxWorld,
	type IOutboxWorld
} from './helpers/asset-payments-outbox';
import {
	deliveriesOf,
	deliveryRecordsOf,
	outboxModuleOf
} from './helpers/asset-payments-delivery';
import type { AssetUpdateChange } from '../../src/lightning/channel/asset-splice-update-provider';
import type { SqliteStorage } from '../../src/lightning/storage/sqlite-storage';

const T12 = 'Error: Asset update delivery failed: payment layer down';
const T13 = 'Error: Asset HTLC outcome not taken by the host: host down';
const SHA = Buffer.alloc(32, 0x5a);
const hex8 = (b: Buffer): string => b.toString('hex').slice(0, 8);
const add = (
	id: bigint,
	n: number,
	options: IAddOptions = {}
): AssetUpdateChange =>
	v2Add(id, n, undefined, { amountMsat: 1_000_000n, ...options });
const forwarded = (id: bigint, n: number): string =>
	`forwarded ${id} 1000000 ${hex8(hashOf(n))}`;
const fulfilled = (id: bigint, n: number): string =>
	`fulfilled ${id} ${hex8(preimageOf(n))}`;
/** An outcome as the world's port records it: 3 units of payment `n`. */
const outcome = (
	kind: 'fulfilled' | 'failed',
	direction: 'OFFERED' | 'RECEIVED',
	id: bigint,
	n: number
): string => `${kind} ${direction} ${id} 3 ${hex8(hashOf(n))}`;
const records = (w: IOutboxWorld, i: number): string[] =>
	deliveryRecordsOf(w.store(i), w.id);

/** Side `from` admits `changes` (adds at their own ids), then the world drains. */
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

type Append = SqliteStorage['appendAssetSpliceEvent'];
/**
 * Side i dies at the first append `match` takes: that append and every
 * later one on its store throw, and its predicate goes false, so nothing
 * more runs there. Its consumer had returned: this is a crash before the
 * ack.
 */
function crashAt(
	w: IOutboxWorld,
	i: number,
	match: (e: Record<string, unknown>) => boolean
): void {
	const store = w.store(i);
	const append = store.appendAssetSpliceEvent.bind(store) as Append;
	let dead = false;
	sinon.stub(store, 'appendAssetSpliceEvent').callsFake(((
		id: string,
		head: never,
		e: Record<string, unknown>
	) => {
		if (!dead && match(e)) {
			dead = true;
			w.enabled[i] = false;
		}
		if (dead) throw new Error('crashed');
		return append(id, head, e);
	}) as unknown as Append);
}
/** Side i starts again: a new transport over its store, and its start pass before any reestablish. */
async function revive(w: IOutboxWorld, i: number): Promise<void> {
	(w.store(i).appendAssetSpliceEvent as unknown as sinon.SinonStub).restore();
	w.enabled[i] = true;
	w.restart(i);
	w.deliver(i);
	await w.drain();
}
/** The ack of a delivery at `index`, of the payment stream or the host's. */
const ack =
	(index: number, stream?: string) =>
	(e: Record<string, unknown>): boolean =>
		e.kind === 'asset-update-delivered' &&
		e.closed === undefined &&
		e.index === index &&
		e.stream === stream;

describe('Routed asset payments: the two streams of delivery (#2187 Step 3b2, section 15, D3, D7, D9, NIT-6 and SHOULD-7)', function () {
	this.timeout(150000);
	let w: IOutboxWorld | undefined;
	afterEach(() => {
		sinon.restore();
		w?.close();
		w = undefined;
	});

	it('D3. a crash before each ack, for a forward, a fulfil, a fail, a malformed fail and an outcome, delivers that one once more and no other', async () => {
		await withPaymentsSwitch(async () => {
			w = await outboxWorld({ payments: [true, true], outcomes: true });
			// A forward: side 0 dies before the second add's ack.
			crashAt(w, 0, ack(1));
			await round(
				w,
				1,
				[0n, 1n, 2n, 3n].map((k) => add(k, 100 + Number(k)))
			);
			expect(w.rounds[0]).to.deep.equal([
				forwarded(0n, 100),
				forwarded(1n, 101)
			]);
			await revive(w, 0);
			expect(w.rounds[0]).to.deep.equal([
				forwarded(0n, 100),
				forwarded(1n, 101),
				forwarded(1n, 101),
				forwarded(2n, 102),
				forwarded(3n, 103)
			]);
			await w.reconnect();
			// A fulfil, and the host stream: side 1 dies before its fulfil's ack,
			// side 0 before its outcome's.
			crashAt(w, 1, ack(0));
			crashAt(w, 0, ack(0, 'outcomes'));
			await round(w, 0, [fulfil(0n, 100)]);
			expect(w.rounds[1]).to.deep.equal([fulfilled(0n, 100)]);
			expect(w.outcomes[0]).to.deep.equal([
				outcome('fulfilled', 'RECEIVED', 0n, 100)
			]);
			expect(w.outcomes[1]).to.deep.equal([]);
			await revive(w, 0);
			await revive(w, 1);
			expect(w.rounds[1]).to.deep.equal([
				fulfilled(0n, 100),
				fulfilled(0n, 100)
			]);
			expect(w.outcomes[0]).to.deep.equal([
				outcome('fulfilled', 'RECEIVED', 0n, 100),
				outcome('fulfilled', 'RECEIVED', 0n, 100)
			]);
			expect(w.outcomes[1]).to.deep.equal([
				outcome('fulfilled', 'OFFERED', 0n, 100)
			]);
			await w.reconnect();
			// A fail, then a malformed fail: side 1 dies before each ack.
			crashAt(w, 1, ack(0));
			await round(w, 0, [fail(1n)]);
			await revive(w, 1);
			await w.reconnect();
			crashAt(w, 1, ack(0));
			await round(w, 0, [malformed('peer', 2n, SHA, 0x8000 | 4)]);
			await revive(w, 1);
			await w.reconnect();
			const bad = `malformed 2 ${hex8(SHA)} ${0x8000 | 4}`;
			expect(w.rounds[1]).to.deep.equal([
				fulfilled(0n, 100),
				fulfilled(0n, 100),
				'failed 1 292',
				'failed 1 292',
				bad,
				bad
			]);
			expect(w.outcomes[1]).to.deep.equal([
				outcome('fulfilled', 'OFFERED', 0n, 100),
				outcome('failed', 'OFFERED', 1n, 101),
				outcome('failed', 'OFFERED', 2n, 102)
			]);
			// Nothing is left, and a block delivers nothing again.
			w.block(0);
			w.block(1);
			await w.drain();
			expect(w.rounds[0]).to.have.length(5);
			expect(w.rounds[1]).to.have.length(6);
			for (const i of [0, 1]) {
				const d = deliveriesOf(w.store(i), w.id);
				expect([d.payments.length, d.outcomes.length]).to.deep.equal([0, 0]);
			}
		});
	});

	it('D7. outcomes for removals both ways; a host that throws: T13 once a pass, retried each block, and the payment stream goes on; above 1,000 outcomes not taken an add answers T8', async () => {
		await withPaymentsSwitch(async () => {
			w = await outboxWorld({ payments: [true, true], outcomes: true });
			// HTLC 0 each way, then side 0 fulfils the peer's and side 1 fails
			// side 0's.
			await round(w, 1, [add(0n, 100)]);
			await round(w, 0, [add(0n, 1)]);
			await round(w, 0, [fulfil(0n, 100)]);
			await round(w, 1, [fail(0n)]);
			expect(w.outcomes[0]).to.deep.equal([
				outcome('fulfilled', 'RECEIVED', 0n, 100),
				outcome('failed', 'OFFERED', 0n, 1)
			]);
			expect(w.outcomes[1]).to.deep.equal([
				outcome('fulfilled', 'OFFERED', 0n, 100),
				outcome('failed', 'RECEIVED', 0n, 1)
			]);
			// Side 0's host down: side 1 fails one of side 0's adds, fulfils the
			// other and adds one, in one round.
			await round(w, 0, [add(1n, 2), add(2n, 3)]);
			w.outcomesDown[0] = true;
			const t13 = (): number => w!.errors[0].filter((e) => e === T13).length;
			await round(w, 1, [fail(1n), fulfil(2n, 3), add(1n, 101)]);
			// The payment stream went on.
			expect(w.rounds[0].slice(-3)).to.deep.equal([
				'failed 1 292',
				fulfilled(2n, 3),
				forwarded(1n, 101)
			]);
			expect(w.outcomes[0]).to.have.length(2);
			expect(t13()).to.equal(1);
			expect(deliveriesOf(w.store(0), w.id).outcomes).to.have.length(2);
			// Each block tries again, and reports once.
			w.block(0);
			await w.drain();
			expect(t13()).to.equal(2);
			w.block(0);
			await w.drain();
			expect(t13()).to.equal(3);
			// Above 1,000 outcomes not taken an add answers T8; at 1,000 it is
			// admitted.
			const os = outboxModuleOf();
			const real = os.assetUpdateDeliveries as (...a: unknown[]) => {
				outcomes: unknown[];
			};
			let count = 1001;
			const stub = sinon
				.stub(os, 'assetUpdateDeliveries')
				.callsFake((...a: unknown[]) => {
					const d = real(...a);
					return { ...d, outcomes: Array(count).fill(d.outcomes[0]) };
				});
			try {
				const k = w.nextId(0);
				expect(w.admit(0, add(k, 9), k)).to.deep.equal({
					ok: false,
					error:
						'The channel holds 1001 outcomes of asset HTLCs that its host has not taken (onHtlcResolved), and offers no further asset HTLC until it has'
				});
				count = 1000;
				expect(w.admit(0, add(k, 9), k)).to.deep.equal({ ok: true });
			} finally {
				stub.restore();
			}
			// The host back: both taken, and no report after.
			w.outcomesDown[0] = false;
			w.block(0);
			await w.drain();
			expect(w.outcomes[0].slice(-2)).to.deep.equal([
				outcome('failed', 'OFFERED', 1n, 2),
				outcome('fulfilled', 'OFFERED', 2n, 3)
			]);
			w.block(0);
			await w.drain();
			expect(t13()).to.equal(3);
			expect(deliveriesOf(w.store(0), w.id).outcomes).to.deep.equal([]);
		});
	});

	it('D9. the peer loses the pair with an HTLC in flight: its fulfil, in a version 1 round, is delivered with its outcome', async () => {
		await withPaymentsSwitch(async () => {
			w = await outboxWorld({ payments: [true, true], outcomes: true });
			await round(w, 0, [add(0n, 1)]);
			w.payments[0] = w.payments[1] = false;
			await w.reconnect();
			await round(w, 1, [fulfil(0n, 1)]);
			expect(w.remembered(0, 2)?.version).to.equal(1);
			expect(w.rounds[0]).to.deep.equal([fulfilled(0n, 1)]);
			expect(w.outcomes[0]).to.deep.equal([
				outcome('fulfilled', 'OFFERED', 0n, 1)
			]);
			expect(w.outcomes[1]).to.deep.equal([
				outcome('fulfilled', 'RECEIVED', 0n, 1)
			]);
			expect(w.head(0).committed!.htlcs).to.deep.equal([]);
		});
	});

	it('NIT-6. a host without onHtlcResolved gets no outcome record and no count, while the payment stream is delivered (v1.1 NIT-6)', async () => {
		await withPaymentsSwitch(async () => {
			w = await outboxWorld({ payments: [true, true] });
			await round(w, 1, [add(0n, 100)]);
			await round(w, 0, [fulfil(0n, 100)]);
			expect(w.rounds[0]).to.deep.equal([forwarded(0n, 100)]);
			expect(w.rounds[1]).to.deep.equal([fulfilled(0n, 100)]);
			expect(records(w, 0)).to.deep.equal(['start 1', 'ack 1/0']);
			expect(records(w, 1)).to.deep.equal(['start 1', 'ack 2/0']);
			for (const i of [0, 1])
				expect(deliveriesOf(w.store(i), w.id).outcomes).to.deep.equal([]);
		});
	});

	it("SHOULD-7. the pass reads each round's intent from its stage in its one history read: a start pass over three undelivered rounds reads the journal as often as over one (v1.1 SHOULD-7)", async () => {
		await withPaymentsSwitch(async () => {
			w = await outboxWorld({ payments: [true, true] });
			w.roundsDown[0] = true;
			const store = w.store(0);
			const read = store.readAssetSpliceJournal.bind(store);
			let reads = 0;
			sinon.stub(store, 'readAssetSpliceJournal').callsFake(((id: string) => {
				reads++;
				return read(id);
			}) as typeof store.readAssetSpliceJournal);
			const pass = async (): Promise<number> => {
				const errors = w!.errors[0].length;
				reads = 0;
				w!.deliver(0);
				await w!.drain();
				// The pass tried a delivery, which failed.
				expect(w!.errors[0].slice(errors)).to.deep.equal([T12]);
				return reads;
			};
			await round(w, 1, [add(0n, 100)]);
			const one = await pass();
			await round(w, 1, [add(1n, 101)]);
			await round(w, 1, [add(2n, 102)]);
			expect(deliveriesOf(store, w.id).payments).to.have.length(3);
			expect(await pass()).to.equal(one);
		});
	});
});
