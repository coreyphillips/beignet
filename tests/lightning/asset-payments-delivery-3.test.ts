/**
 * #2187 Step 3b2, contract section 15 with v1.1: the version 1 add's
 * fail-back, between two update transports with an outbox port each
 * (helpers/asset-payments-outbox.ts), side 0 the opener. Side 1's version
 * 1 adds are remembered before the pair and sent at the reestablish that
 * has it, so side 0 takes a version 1 intent from a peer with the pair.
 *
 * - D6 (5, 6): no htlc:forwarded; failed back with `10 07 00 00`, which
 *   commits.
 * - D6b: the fail-back is acked only once admit answers ok or T4; another
 *   refusal is reported once, left unacked and tried again (v1.1 SHOULD-4
 *   (b)).
 * - D6c: the fail-back's append throws after the device commit: admit
 *   answers ok, the delivery is acked and the fail commits (v1.1 MUST-6).
 */
import { expect } from 'chai';
import sinon from 'sinon';
import { v1Add, withPaymentsSwitch } from './helpers/asset-payments-round';
import {
	admitOf,
	changeText,
	outboxWorld,
	type IAdmission,
	type IOutboxWorld
} from './helpers/asset-payments-outbox';
import { deliveryRecordsOf } from './helpers/asset-payments-delivery';
import { deviceAuthority } from './helpers/channel-type-record';
import type { SqliteStorage } from '../../src/lightning/storage/sqlite-storage';

const T4 = 'Asset channel exit requested: no change is admitted';
const QUIET = 'A conversion of this channel is in progress';
const heads = (w: IOutboxWorld): string[] => [w.headText(0), w.headText(1)];
const roundAt = (w: IOutboxWorld, i: number, h: number | bigint): string[] =>
	(w.remembered(i, h)?.changes ?? []).map(changeText);
const records = (w: IOutboxWorld, i: number): string[] =>
	deliveryRecordsOf(w.store(i), w.id);
const committed = (w: IOutboxWorld, i: number): string[] =>
	w.head(i).committed!.htlcs.map((h) => h.offeredBy + '/' + h.id);

/**
 * Side 1, off the profile and without the pair, remembers a version 1 round
 * of adds `ids` whose frames are all lost.
 */
async function rememberV1(w: IOutboxWorld, ids: bigint[]): Promise<void> {
	w.enabled[1] = false;
	w.dropPhases(1);
	expect(
		await w.start(
			1,
			ids.map((k) => v1Add(k, 50 + Number(k), { amountMsat: 1_000_000n }))
		)
	).to.equal('resolved');
	await w.drain();
	w.deliverAll();
	expect(w.remembered(1, 1)?.version).to.equal(1);
	expect(w.remembered(0, 1)).to.equal(undefined);
}
/** Both inits gain the pair; at the reestablish side 1 sends its version 1 round. */
async function pairAndReconnect(w: IOutboxWorld): Promise<void> {
	w.payments[0] = w.payments[1] = true;
	await w.reconnect();
	await w.drain();
}

describe("Routed asset payments: a version 1 add's fail-back (#2187 Step 3b2, section 15, D6, D6b and D6c)", function () {
	this.timeout(150000);
	let w: IOutboxWorld | undefined;
	afterEach(() => {
		sinon.restore();
		w?.close();
		w = undefined;
	});

	for (const g of [5, 6] as const)
		it(`D6 (generation ${g}). a version 1 add from a peer with the pair is not delivered as htlc:forwarded: it is failed back with 10 07 00 00, which commits`, async () => {
			await withPaymentsSwitch(async () => {
				w = await outboxWorld({ generation: g, payments: [false, false] });
				await rememberV1(w, [0n]);
				await pairAndReconnect(w);
				expect(w.remembered(0, 1)?.version).to.equal(1);
				expect(w.rounds[0]).to.deep.equal([]);
				expect(records(w, 0)).to.deep.equal(['start 1', 'ack 1/0']);
				// The fail-back, in a version 2 round of side 0.
				const back = w.remembered(0, 2)!;
				expect(back.version).to.equal(2);
				expect(roundAt(w, 0, 2)).to.deep.equal(['fail 0']);
				expect(
					(back.changes[0] as { reason: Buffer }).reason.toString('hex')
				).to.equal('10070000');
				expect(heads(w)).to.deep.equal([
					'next=3 inProgress=false',
					'next=3 inProgress=false'
				]);
				expect(committed(w, 0)).to.deep.equal([]);
				expect(committed(w, 1)).to.deep.equal([]);
			});
		});

	it('D6b. the fail-back is acked once admit answers ok or T4; another refusal is reported once, left unacked, and tried again at each block until admitted (v1.1 SHOULD-4 (b))', async () => {
		await withPaymentsSwitch(async () => {
			w = await outboxWorld({ payments: [false, false] });
			await rememberV1(w, [0n, 1n]);
			type Admit = (id: string, change: unknown, e?: bigint) => IAdmission;
			const real = admitOf(w.sides[0]);
			let quiet = true;
			sinon
				.stub(w.sides[0] as unknown as { admit: Admit }, 'admit')
				.callsFake((id: string, change: unknown, e?: bigint): IAdmission => {
					const c = change as { kind: string; id?: bigint };
					if (c.kind === 'fail' && c.id === 0n) return { ok: false, error: T4 };
					if (c.kind === 'fail' && c.id === 1n && quiet)
						return { ok: false, error: QUIET };
					return real(id, change, e);
				});
			await pairAndReconnect(w);
			const reported = (): number =>
				w!.errors[0].filter((e) => e === 'Error: ' + QUIET).length;
			expect(records(w, 0)).to.deep.equal(['start 1', 'ack 1/0']);
			expect(reported()).to.equal(1);
			for (let k = 0; k < 2; k++) {
				w.block(0);
				await w.drain();
			}
			expect(records(w, 0)).to.deep.equal(['start 1', 'ack 1/0']);
			expect(reported()).to.equal(1);
			expect(w.outboxRecords(0)).to.equal(0);
			// The refusal clears: admitted, acked, and committed.
			quiet = false;
			w.block(0);
			await w.drain();
			expect(records(w, 0)).to.deep.equal(['start 1', 'ack 1/0', 'ack 1/1']);
			expect(roundAt(w, 0, 2)).to.deep.equal(['fail 1']);
			expect(committed(w, 1)).to.deep.equal(['local/0']);
			expect(heads(w)).to.deep.equal([
				'next=3 inProgress=false',
				'next=3 inProgress=false'
			]);
		});
	});

	it("D6c. the fail-back's append throws after the device commit: admit answers ok, the delivery is acked, and the fail commits (v1.1 MUST-6)", async () => {
		await withPaymentsSwitch(async () => {
			w = await outboxWorld({ payments: [false, false] });
			await rememberV1(w, [0n]);
			const store = w.store(0);
			const authority = deviceAuthority(store);
			const commit = authority.commitLifecycleEntry.bind(authority);
			const append = store.appendAssetSpliceEvent.bind(
				store
			) as SqliteStorage['appendAssetSpliceEvent'];
			let armed = false,
				fired = false;
			sinon.stub(store, 'appendAssetSpliceEvent').callsFake(((
				id: string,
				head: never,
				e: { kind: string }
			) => {
				if (!fired && e.kind === 'asset-update-outbox') armed = true;
				return append(id, head, e);
			}) as unknown as SqliteStorage['appendAssetSpliceEvent']);
			sinon
				.stub(authority, 'commitLifecycleEntry')
				.callsFake((slot: string, encoded: string): void => {
					commit(slot, encoded);
					if (armed) {
						armed = false;
						fired = true;
						throw new Error('wallet insert failed');
					}
				});
			await pairAndReconnect(w);
			sinon.restore();
			expect(fired).to.equal(true);
			expect(w.outboxRecords(0)).to.equal(1);
			expect(records(w, 0)).to.deep.equal(['start 1', 'ack 1/0']);
			expect(roundAt(w, 0, 2)).to.deep.equal(['fail 0']);
			expect(committed(w, 1)).to.deep.equal([]);
			expect(heads(w)).to.deep.equal([
				'next=3 inProgress=false',
				'next=3 inProgress=false'
			]);
		});
	});
});
