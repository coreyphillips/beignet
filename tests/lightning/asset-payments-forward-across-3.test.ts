/**
 * #2187 Step 5b2, contract section 11 with v1.1: forwards from C over ch1
 * through B toward ch2, a second channel of the private splice profile to
 * D (helpers/asset-payments-forward-across.ts): refusals after the terms,
 * the gate, and the counts.
 *
 * - F4: after the terms, each 4103 at C with the decision before ch1's
 *   outbox fail, the host told never-offered naming the out and, at the
 *   fail's round (#2187 Step 7, 7c), incoming failed, nothing at D:
 *   a quote naming ch1 and ch2 answered with custom records only (both
 *   order pins, green at base); a value short of 5,000 and the fee; a quote
 *   naming ch2 with D cut (P5); ch2's admission refusing the add once:
 *   forward_refused, the link deleted, the row's out removed (read at the
 *   outbox fail; the row retires at the fail's round).
 * - F5: the gate sees both legs as asset legs; its refusal fails C, the
 *   host told never-offered naming ch2.
 * - E1: forwardsInFlight 1 on ch1 and on ch2 while D holds the add; with
 *   the host's hook throwing, undeliveredForwardLegEnds 1 on each after D
 *   fulfils and a block, one forward_leg_end_refused at each later block;
 *   lifted, each end told once at the next block, and the row goes.
 *
 * Texts are literals. Mutants are listed in the worker's mutants log (the
 * worker's mutants-<head>.log names each).
 */
import { expect } from 'chai';
import { scratch } from './helpers/channel-type-pairs';
import { preimageOf, withPaymentsSwitch } from './helpers/asset-payments-round';
import { receivedOf } from './helpers/asset-payments-node';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import {
	QUOTE,
	cRowOf,
	feeOf,
	onOutboxChange,
	orderOf
} from './helpers/asset-payments-forward';
import {
	TCF,
	TWO,
	acrossWorld,
	endsText,
	hex8,
	logsOf,
	reasonsSince,
	type IAcrossWorld
} from './helpers/asset-payments-forward-across';

const CAME_IN_ON = 'outgoingChannel is the asset channel the HTLC came in on';
const P1 =
	'the terms are refused: outgoingHtlc does not carry allocations of 1 to 483 issuances, at most a 1,024-byte host record and a carrier above zero, and no custom records';
const P5 =
	'the outgoing channel of the private splice profile takes no new HTLC now';
const SHORT =
	"the incoming HTLC's value does not cover the amount to forward and the outgoing channel's fee";
const P8 = 'forward_leg_end_refused';
const VALUE = 5_000n + feeOf(5_000n);

const infoOf = (w: IAcrossWorld, id: Buffer): Record<string, unknown> =>
	w.B.node.getAuxiliaryChannelInfo(id) as unknown as Record<string, unknown>;

describe('Routed asset payments: forwards between two channels of the private splice profile, refusals after the terms, the gate and the counts (#2187 Step 5b2, section 11 with v1.1, F4, F5, E1)', function () {
	this.timeout(120000);
	withAssetOpens();
	const s = scratch('asset-payments-forward-across-3-');
	afterEach(() => s.release());

	it("F4. after the terms, each 4103 with the decision before ch1's outbox fail, never-offered naming the out, nothing at D: a quote naming ch1; ch2 with custom records only (P1); a value short of the fee; ch2 with D cut (P5); ch2's admission refusing the add once (forward_refused, the link deleted, the row's out removed)", async () => {
		await withPaymentsSwitch(async () => {
			const w = await acrossWorld(s, { generation: 5 });
			const ch1 = w.p.channelId;
			const ch2 = w.second.channelId;
			const k = w.second.nextId();
			const order = orderOf(w);
			const refusedAfter = async (
				what: string,
				scid: Buffer,
				out: Buffer,
				reasons: (n0: number) => string[],
				expected: string[]
			): Promise<bigint> => {
				const n0 = w.logs.length;
				const told = w.ends.length;
				const failed = w.cFailed.length;
				const asked = w.asks.length;
				const o0 = order.length;
				const add = w.cAdd({ scid, preimage: preimageOf(40 + failed) });
				await w.settle();
				expect(reasons(n0), what).to.deep.equal(expected);
				expect(w.asks.length, what).to.equal(asked + 1);
				expect(w.cFailed.slice(failed), what).to.deep.equal([
					`${add.id} origin 0 code ${TCF}`
				]);
				const mine = order.slice(o0);
				const decided = mine.findIndex((x) => x.includes('+in.decision'));
				expect(decided, what).to.be.greaterThan(-1);
				expect(mine.indexOf(`outbox fail ${add.id}`), what).to.be.greaterThan(
					decided
				);
				// The incoming end joins it at the fail's round (#2187 Step 7,
				// 7c, section 3).
				expect(endsText(w, told), what).to.deep.equal([
					`outgoing never-offered ${hex8(out)}`,
					`incoming failed ${hex8(ch1)}`
				]);
				expect(w.second.nextId(), what).to.equal(k);
				expect(receivedOf(w.second.D, ch2, k), what).to.equal(undefined);
				return add.id;
			};
			// A quote naming ch1.
			w.answer.terms = (r): unknown => w.terms(r);
			await refusedAfter('ch1', QUOTE, ch1, (n0) => reasonsSince(w, n0), [
				CAME_IN_ON
			]);
			// ch2 answered with custom records only.
			w.answer.terms = (): unknown => ({
				outgoingChannel: {
					channelId: Buffer.from(ch2),
					peerPubkey: w.second.peer
				},
				incomingValueMsat: VALUE,
				outgoingHtlc: {
					customRecords: new Map([[65543n, Buffer.from('aa', 'hex')]]),
					wireAmountMsat: 1_000_000n
				}
			});
			await refusedAfter('P1', QUOTE, ch2, (n0) => reasonsSince(w, n0), [P1]);
			// A value short of the amount and the fee.
			w.answer.terms = (r): unknown => ({
				...(w.second.terms(r) as Record<string, unknown>),
				incomingValueMsat: VALUE - 1n
			});
			await refusedAfter('value', QUOTE, ch2, (n0) => reasonsSince(w, n0), [
				SHORT
			]);
			// A quote naming ch2 with D cut.
			w.answer.terms = (r): unknown => w.second.terms(r);
			w.second.cut();
			await refusedAfter('P5', QUOTE, ch2, (n0) => reasonsSince(w, n0), [P5]);
			await w.second.reconnect();
			// ch2's admission refuses the add once.
			const m = w.B.manager as unknown as Record<
				string,
				(id: Buffer, ...a: unknown[]) => unknown
			>;
			const addHtlc = m.addHtlc.bind(w.B.manager);
			// #2187 Step 7, 7c (v1.1 NIT-3): the row as B's outbox takes the
			// fail, before the fail's round retires it.
			const atFail = new Map<string, ReturnType<typeof cRowOf>>();
			const lift = onOutboxChange(w, (c): void => {
				if (c.startsWith('fail '))
					atFail.set(c, cRowOf(w, BigInt(c.slice('fail '.length))));
			});
			let refuse = 1;
			m.addHtlc = (id: Buffer, ...a: unknown[]): unknown =>
				Buffer.isBuffer(id) && id.equals(ch2) && refuse-- > 0
					? { ok: false, actions: [], error: 'refused by the test' }
					: addHtlc(id, ...a);
			const id = await refusedAfter(
				'admission',
				w.second.alias(),
				ch2,
				(n0) =>
					w.logs
						.slice(n0)
						.filter((l) => l.action === 'forward_refused')
						.map((l) => String(l.data.reason)),
				['refused by the test']
			);
			expect(refuse).to.equal(0);
			expect(
				logsOf(w, 'forward_refused').map((d) => d.outChannelId)
			).to.deep.equal([w.second.id]);
			expect(w.links()).to.deep.equal([]);
			expect(w.B.store.loadAllForwardedHtlcs()).to.deep.equal([]);
			lift();
			const row = atFail.get(`fail ${id}`);
			expect(row?.ask).to.not.equal(undefined);
			expect(row?.out).to.equal(undefined);
			expect(cRowOf(w, id)).to.equal(undefined);
			w.close();
		});
	});

	it('F5. the gate sees the profile incoming leg (auxiliaryChannel, units 9, the worth) and ch2 as an asset leg; its refusal fails C, 4103, the host told never-offered naming ch2, nothing at D', async () => {
		await withPaymentsSwitch(async () => {
			const w = await acrossWorld(s, { generation: 5 });
			const ch2 = w.second.channelId;
			const k = w.second.nextId();
			const seen: Record<string, unknown>[] = [];
			w.B.node.setAuxiliaryForwardGate((f): string => {
				seen.push(f as unknown as Record<string, unknown>);
				return 'not today';
			});
			const n0 = w.logs.length;
			const add = w.cAdd({
				scid: w.second.alias(),
				preimage: preimageOf(51),
				allocations: TWO
			});
			await w.settle();
			expect(seen.length).to.equal(1);
			const incoming = seen[0].incoming as Record<string, unknown>;
			const outgoing = seen[0].outgoing as Record<string, unknown>;
			expect(incoming.auxiliaryChannel).to.equal(true);
			expect(incoming.auxiliaryAmount).to.equal(9n);
			expect(incoming.valueMsat).to.equal(VALUE);
			expect(incoming.wireAmountMsat).to.equal(1_000_000n);
			expect((incoming.channelId as Buffer).equals(w.p.channelId)).to.equal(
				true
			);
			expect(outgoing.auxiliaryChannel).to.equal(true);
			expect((outgoing.channelId as Buffer).equals(ch2)).to.equal(true);
			expect(outgoing.amountMsat).to.equal(5_000n);
			expect(reasonsSince(w, n0)).to.deep.equal([
				'the gate refused the forward: not today'
			]);
			expect(w.cFailed).to.deep.equal([`${add.id} origin 0 code ${TCF}`]);
			expect(endsText(w)).to.include(`outgoing never-offered ${hex8(ch2)}`);
			expect(w.second.nextId()).to.equal(k);
			expect(receivedOf(w.second.D, ch2, k)).to.equal(undefined);
			expect(w.links()).to.deep.equal([]);
			w.close();
		});
	});

	it('E1 (v1.1 NIT-1). forwardsInFlight 1 on ch1 and on ch2 while D holds the add; the hook throwing: undeliveredForwardLegEnds 1 on each after D fulfils and a block, one forward_leg_end_refused at each later block; lifted, each end told once at the next block, then the row goes', async () => {
		await withPaymentsSwitch(async () => {
			const w = await acrossWorld(s, { generation: 5 });
			const ch1 = w.p.channelId;
			const ch2 = w.second.channelId;
			const count = (): number => w.logs.filter((l) => l.action === P8).length;
			const preimage = preimageOf(61);
			const k = w.second.nextId();
			w.cAdd({ scid: w.second.alias(), preimage });
			await w.settle();
			expect(receivedOf(w.second.D, ch2, k)).to.not.equal(undefined);
			expect(infoOf(w, ch1).forwardsInFlight).to.equal(1);
			expect(infoOf(w, ch2).forwardsInFlight).to.equal(1);
			w.endsDown.value = true;
			expect(w.second.fulfil(k, preimage).ok).to.equal(true);
			await w.settle();
			expect(w.cFulfilled.length).to.equal(1);
			expect(infoOf(w, ch1).forwardsInFlight).to.equal(undefined);
			expect(infoOf(w, ch2).forwardsInFlight).to.equal(undefined);
			await w.block();
			expect(infoOf(w, ch1).undeliveredForwardLegEnds).to.equal(1);
			expect(infoOf(w, ch2).undeliveredForwardLegEnds).to.equal(1);
			const before = count();
			await w.block();
			expect(count() - before).to.equal(1);
			expect(infoOf(w, ch1).undeliveredForwardLegEnds).to.equal(1);
			expect(infoOf(w, ch2).undeliveredForwardLegEnds).to.equal(1);
			expect(w.ends).to.deep.equal([]);
			w.endsDown.value = false;
			await w.block();
			expect(endsText(w).sort()).to.deep.equal([
				`incoming fulfilled ${hex8(ch1)}`,
				`outgoing fulfilled ${hex8(ch2)}`
			]);
			expect(infoOf(w, ch1).undeliveredForwardLegEnds).to.equal(undefined);
			expect(infoOf(w, ch2).undeliveredForwardLegEnds).to.equal(undefined);
			expect(w.rows()).to.deep.equal([]);
			w.close();
		});
	});
});
