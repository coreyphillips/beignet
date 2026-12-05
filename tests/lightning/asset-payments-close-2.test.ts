/**
 * #2187 Step 3b1, contract section 15 with v1.1: stalled rounds, the
 * pump's reports and 3a's carried notes, between two update transports
 * with an outbox port each (helpers/asset-payments-outbox.ts), generation
 * 5, side 0 the opener.
 *
 * - C2c: the pump reports a host refusal once per height, and a passing
 *   refusal not at all (v1.1 NIT-8).
 * - C7, C8: a stalled own version 2 record of the opener and of the
 *   acceptor (v1.1 MUST-5).
 * - N3: a refusal frame whose digest is not its attempt is unmatched.
 * - N7: a channel gone from the manager leaves the replacements.
 */
import { expect } from 'chai';
import {
	PHASE,
	fee,
	fulfil,
	paymentsHost,
	refusalPayload,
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
const roundAt = (w: IOutboxWorld, i: number, h: number | bigint): string[] =>
	(w.remembered(i, h)?.changes ?? []).map(changeText);
const never = (...ids: bigint[]): { kind: string; htlcId: bigint }[] =>
	ids.map((htlcId) => ({ kind: 'never-offered', htlcId }));

/** Side `from` adds HTLCs `ids` to the other side, committed on both. */
async function adds(
	w: IOutboxWorld,
	from: number,
	ids: bigint[],
	options: IAddOptions = {}
): Promise<void> {
	for (const id of ids) {
		expect(w.admit(from, add(id, 100 + Number(id), options), id)).to.deep.equal(
			{
				ok: true
			}
		);
		await w.drain();
	}
	expect(w.queued(from)).to.deep.equal([]);
}

describe('Routed asset payments: stalled rounds and reports (#2187 Step 3b1, section 15, C2c, C7, C8, N3 and N7)', function () {
	this.timeout(150000);
	let w: IOutboxWorld | undefined;
	afterEach(() => {
		w?.close();
		w = undefined;
	});

	it("C2c. the pump reports its own host's refusal of a round once at its height, whatever the blocks, and the conversion's passing refusal not at all (v1.1 NIT-8)", async () => {
		await withPaymentsSwitch(async () => {
			let refuse: string | undefined;
			w = await outboxWorld({
				payments: [true, true],
				hosts: (i) =>
					paymentsHost(
						i,
						i === 0 ? { refuse: (): string | undefined => refuse } : {}
					)
			});
			await adds(w, 1, [0n]);
			refuse = 'The host holds no such units';
			expect(w.admit(0, fulfil(0n, 100))).to.deep.equal({ ok: true });
			await w.drain();
			for (let k = 0; k < 3; k++) {
				w.block(0);
				await w.drain();
			}
			expect(w.errors[0]).to.deep.equal([
				'Error: The host holds no such units'
			]);
			refuse = undefined;
			w.refusals[0] = 'The conversion keeps the channel quiet';
			for (let k = 0; k < 3; k++) {
				w.block(0);
				await w.drain();
			}
			expect(w.errors[0]).to.have.length(1);
			expect(w.queued(0)).to.deep.equal(['fulfill 0']);
			w.refusals[0] = undefined;
			w.block(0);
			await w.drain();
			expect(roundAt(w, 0, 2)).to.deep.equal(['fulfill 0']);
			expect(w.errors[0]).to.have.length(1);
		});
	});

	it("C7. the opener's own version 2 round past its margin with its ack lost: the add closes, the opener drops the record, and its replacement carries the fulfil at that height (v1.1 MUST-5)", async () => {
		await withPaymentsSwitch(async () => {
			w = await outboxWorld({ payments: [true, true] });
			await adds(w, 1, [0n]);
			w.heights[0] = undefined;
			expect(w.admit(0, fulfil(0n, 100))).to.deep.equal({ ok: true });
			expect(w.admit(0, add(0n, 1, { cltvExpiry: 600925 }), 0n)).to.deep.equal({
				ok: true
			});
			w.dropNext(1, (m) => m.phase === PHASE.layout_ack);
			w.heights[0] = 600900;
			w.block(0);
			await w.drain();
			expect(roundAt(w, 0, 2)).to.deep.equal(['fulfill 0', 'add 0']);
			expect(w.headText(1)).to.equal('next=2 inProgress=true');
			w.heights[0] = w.heights[1] = 600907;
			await w.reconnect();
			for (const i of [0, 1]) w.block(i);
			await w.drain();
			expect(w.closes(0)).to.deep.equal([
				{ serial: 1, ids: ['0'], cause: 'expiry', height: '2' }
			]);
			expect(w.deliveries[0]).to.deep.equal(never(0n));
			expect(w.records(0, 'asset-update-dropped', 2)).to.have.length(1);
			expect(roundAt(w, 0, 2)).to.deep.equal(['fulfill 0']);
			expect(roundAt(w, 1, 2)).to.deep.equal(['fulfill 0']);
			expect(heads(w)).to.deep.equal([
				'next=3 inProgress=false',
				'next=3 inProgress=false'
			]);
			expect(w.head(0).committed?.htlcs).to.deep.equal([]);
		});
	});

	it("C8. the acceptor's own version 2 round past its margin with its ack lost: the acceptor closes the add and forms its queued fulfil over its record at that height (v1.1 MUST-5)", async () => {
		await withPaymentsSwitch(async () => {
			w = await outboxWorld({ payments: [true, true] });
			await adds(w, 0, [0n]);
			w.dropNext(0, (m) => m.phase === PHASE.layout_ack);
			expect(w.admit(1, add(0n, 1, { cltvExpiry: 600925 }), 0n)).to.deep.equal({
				ok: true
			});
			await w.drain();
			expect(w.admit(1, fulfil(0n, 100))).to.deep.equal({ ok: true });
			await w.drain();
			expect(roundAt(w, 1, 2)).to.deep.equal(['add 0']);
			expect(w.headText(0)).to.equal('next=2 inProgress=true');
			w.heights[0] = w.heights[1] = 600907;
			await w.reconnect();
			for (const i of [0, 1]) w.block(i);
			await w.drain();
			expect(w.closes(1)).to.deep.equal([
				{ serial: 1, ids: ['0'], cause: 'expiry', height: '2' }
			]);
			expect(w.deliveries[1]).to.deep.equal(never(0n));
			expect(w.records(1, 'asset-update-dropped')).to.deep.equal([]);
			expect(roundAt(w, 1, 2)).to.deep.equal(['fulfill 0']);
			expect(roundAt(w, 0, 2)).to.deep.equal(['fulfill 0']);
			expect(heads(w)).to.deep.equal([
				'next=3 inProgress=false',
				'next=3 inProgress=false'
			]);
		});
	});

	it("C8c. the acceptor's stalled record closes its adds once: a new add at the reused id is not closed again, and goes over that record at its height (v1.1 MUST-5)", async () => {
		await withPaymentsSwitch(async () => {
			w = await outboxWorld({ payments: [true, true] });
			w.dropNext(0, (m) => m.phase === PHASE.layout_ack);
			expect(w.admit(1, add(0n, 1, { cltvExpiry: 600925 }), 0n)).to.deep.equal({
				ok: true
			});
			await w.drain();
			w.heights[0] = w.heights[1] = 600907;
			await w.reconnect();
			for (const i of [0, 1]) w.block(i);
			await w.drain();
			expect(w.closes(1)).to.deep.equal([
				{ serial: 1, ids: ['0'], cause: 'expiry', height: '1' }
			]);
			expect(w.admit(1, add(0n, 2, { cltvExpiry: 601500 }), 0n)).to.deep.equal({
				ok: true
			});
			await w.drain();
			expect(w.closes(1)).to.have.length(1);
			expect(w.deliveries[1]).to.deep.equal(never(0n));
			expect(roundAt(w, 1, 1)).to.deep.equal(['add 0']);
			expect(heads(w)).to.deep.equal([
				'next=2 inProgress=false',
				'next=2 inProgress=false'
			]);
			expect(
				w.head(1).committed?.htlcs.map((h): number => h.cltvExpiry)
			).to.deep.equal([601500]);
		});
	});

	it("C8d. while the acceptor's stalled record stands, a new add at the reused id that a conversion holds back still closes at its own expiry margin (v1.1 MUST-5, section 4 step 1)", async () => {
		await withPaymentsSwitch(async () => {
			w = await outboxWorld({ payments: [true, true] });
			w.dropNext(0, (m) => m.phase === PHASE.layout_ack);
			expect(w.admit(1, add(0n, 1, { cltvExpiry: 600925 }), 0n)).to.deep.equal({
				ok: true
			});
			await w.drain();
			w.heights[0] = w.heights[1] = 600907;
			await w.reconnect();
			for (const i of [0, 1]) w.block(i);
			await w.drain();
			expect(w.admit(1, add(0n, 2, { cltvExpiry: 600940 }), 0n)).to.deep.equal({
				ok: true
			});
			// The hold comes before the admission's pump step runs.
			w.holds[1] = true;
			await w.drain();
			expect(w.closes(1)).to.have.length(1);
			expect(w.queued(1)).to.deep.equal(['add 0']);
			w.heights[0] = w.heights[1] = 600916;
			for (const i of [0, 1]) w.block(i);
			await w.drain();
			expect(w.closes(1)).to.deep.equal([
				{ serial: 1, ids: ['0'], cause: 'expiry', height: '1' },
				{ serial: 2, ids: ['0'], cause: 'expiry', height: '1' }
			]);
			expect(w.deliveries[1]).to.deep.equal(never(0n, 0n));
			expect(w.queued(1)).to.deep.equal([]);
		});
	});

	it("C8e. the acceptor's stalled close delivers an earlier unacked never-offered event once, with the new one (v1.1 MUST-5, section 5)", async () => {
		await withPaymentsSwitch(async () => {
			w = await outboxWorld({ payments: [true, true] });
			w.dropNext(0, (m) => m.phase === PHASE.layout_ack);
			expect(w.admit(1, add(0n, 1, { cltvExpiry: 600925 }), 0n)).to.deep.equal({
				ok: true
			});
			await w.drain();
			expect(w.admit(1, add(1n, 2, { cltvExpiry: 600926 }), 1n)).to.deep.equal({
				ok: true
			});
			await w.drain();
			// Add 1 reaches its own margin first, and its delivery throws.
			w.heights[0] = w.heights[1] = 600902;
			w.throwNext(1);
			w.deliver(1);
			await w.drain();
			expect(w.closes(1)).to.deep.equal([
				{ serial: 1, ids: ['1'], cause: 'expiry', height: '1' }
			]);
			expect(w.deliveries[1]).to.deep.equal([]);
			// Then add 0's round stalls: its close delivers both, once each.
			w.heights[0] = w.heights[1] = 600907;
			w.deliver(1);
			await w.drain();
			expect(w.closes(1)).to.deep.equal([
				{ serial: 1, ids: ['1'], cause: 'expiry', height: '1' },
				{ serial: 2, ids: ['0'], cause: 'expiry', height: '1' }
			]);
			expect(w.deliveries[1]).to.deep.equal(never(1n, 0n));
			expect(w.acks(1)).to.have.length(2);
		});
	});

	it("C8f. a refusal of the acceptor's stalled attempt after its close closes nothing more: a new add at the reused id stays pending (v1.1 MUST-5, section 5)", async () => {
		await withPaymentsSwitch(async () => {
			w = await outboxWorld({ payments: [true, true] });
			// The opener never records the layout, so a later resend meets
			// its ledger at its tip and is refused.
			w.dropNext(1, (m) => m.phase === PHASE.layout);
			expect(w.admit(1, add(0n, 1, { cltvExpiry: 600925 }), 0n)).to.deep.equal({
				ok: true
			});
			await w.drain();
			w.heights[0] = w.heights[1] = 600907;
			w.deliver(1);
			await w.drain();
			expect(w.closes(1)).to.deep.equal([
				{ serial: 1, ids: ['0'], cause: 'expiry', height: '1' }
			]);
			expect(w.admit(1, add(0n, 2, { cltvExpiry: 601500 }), 0n)).to.deep.equal({
				ok: true
			});
			// The hold comes before the admission's pump step runs.
			w.holds[1] = true;
			await w.drain();
			w.block(1);
			await w.drain();
			expect(w.errors[1].some((e): boolean => e.includes('refused'))).to.equal(
				true
			);
			expect(w.closes(1)).to.have.length(1);
			expect(w.deliveries[1]).to.deep.equal(never(0n));
			expect(w.queued(1)).to.deep.equal(['add 0']);
		});
	});
	it("C8b. the opener as the receiver of the acceptor's stalled record: its fee start is not held by it, and replaces it on both sides (v1.1 MUST-5)", async () => {
		await withPaymentsSwitch(async () => {
			w = await outboxWorld({ payments: [true, true] });
			w.dropNext(0, (m) => m.phase === PHASE.layout_ack);
			expect(w.admit(1, add(0n, 1, { cltvExpiry: 600925 }), 0n)).to.deep.equal({
				ok: true
			});
			await w.drain();
			expect(w.headText(0)).to.equal('next=1 inProgress=true');
			// The acceptor's pump is held back.
			w.enabled[1] = false;
			w.heights[0] = w.heights[1] = 600907;
			expect(await w.start(0, [fee(300)])).to.equal('resolved');
			await w.drain();
			expect(roundAt(w, 0, 1)).to.deep.equal(['fee 300']);
			expect(roundAt(w, 1, 1)).to.deep.equal(['fee 300']);
			expect(heads(w)).to.deep.equal([
				'next=2 inProgress=false',
				'next=2 inProgress=false'
			]);
		});
	});

	it('N3. a layout_refused frame whose digest is not its attempt is unmatched, and nothing is written', async () => {
		await withPaymentsSwitch(async () => {
			w = await outboxWorld({ payments: [true, true] });
			w.dropNext(1, (m) => m.phase === PHASE.layout_ack);
			expect(w.admit(0, add(0n, 1), 0n)).to.deep.equal({ ok: true });
			await w.drain();
			const attempt = Buffer.from(w.remembered(0, 1)!.entry.attempt, 'hex');
			const payload = refusalPayload(w.id, 1n, attempt, Buffer.from('no'));
			// The frame's digest (bytes 34 to 66 after the 40-byte header) differs.
			payload[40 + 34] ^= 1;
			const before = w.journal(0).length;
			w.inject(1, payload);
			await w.drain();
			expect(w.errors[0].at(-1)).to.equal(
				'Error: Unmatched asset update refusal'
			);
			expect(w.journal(0).length).to.equal(before);
			expect(w.closes(0)).to.deep.equal([]);
			expect(w.queued(0)).to.deep.equal(['add 0']);
		});
	});

	it('N7. a channel gone from the manager leaves the replacements at the block, and its reestablish forms the replacement from the journal', async () => {
		await withPaymentsSwitch(async () => {
			w = await outboxWorld({ payments: [true, true] });
			w.dropNext(1, (m) => m.phase === PHASE.layout_ack);
			expect(await w.start(0, [fee(300)])).to.equal('resolved');
			await w.drain();
			w.payments[0] = w.payments[1] = false;
			w.heights[0] = undefined;
			await w.reconnect();
			const replacing = (): boolean =>
				(w!.sides[0] as unknown as { replacing: Set<string> }).replacing.has(
					w!.id
				);
			expect(w.records(0, 'asset-update-dropped', 1)).to.have.length(1);
			expect(replacing()).to.equal(true);
			w.away[0] = true;
			w.block(0);
			await w.drain();
			expect(replacing()).to.equal(false);
			w.away[0] = false;
			w.heights[0] = 600900;
			w.sides[0].resume(w.peerOf(0), w.id);
			await w.drain();
			expect(roundAt(w, 0, 1)).to.deep.equal(['fee 300']);
			expect(w.remembered(0, 1)?.version).to.equal(1);
			expect(heads(w)).to.deep.equal([
				'next=2 inProgress=false',
				'next=2 inProgress=false'
			]);
		});
	});
});
