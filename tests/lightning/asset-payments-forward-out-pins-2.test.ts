/**
 * #2187 Step 5a: more pins the mutation checks asked for (the worker's
 * mutants-<head>.log names each), in the world of
 * helpers/asset-payments-forward.ts.
 *
 * - N10: the ask's row write throws: refused at the mark, the host unasked.
 * - N11 (v1.1 NIT-8): the taken write throws: refused, and the host's
 *   never-offered end, kept in memory, is written and told once at a block.
 * - N12: a row's ask mark from before a stop makes a refusal before the ask
 *   tell the host both ends, with the ask's next hop and amount.
 * - N13: a host that throws is told nothing.
 * - N14: a refusal after the terms tells the lane's incoming end with the
 *   ask's next hop and the taken value.
 * - N15: a settle waiting for the inbound tells the outgoing end once.
 * - N39: a host without the leg-ends hook keeps a linked row (the history's
 *   outgoing allocations).
 * - N16: a never-offered fail refused by the inbound is made by the owed
 *   pass at the next block (the leg reads closed).
 * - N17: a read of the outgoing end that throws fails nothing.
 * - N18 (v1.1 SHOULD-2): a link at an id with no add is dropped at a block
 *   and its inbound failed back, only once the drop commits.
 * - N34 (v1.1 SHOULD-1): the restore's drop reads the row's hash when the
 *   inbound is gone.
 * - N37: the dispatch's HTLC limit tells a host asked before a stop.
 * - N19, N20: the pre-checks' info read throwing (P5), and the outcomes
 *   bound.
 *
 * Texts are literals.
 */
import { expect } from 'chai';
import { scratch } from './helpers/channel-type-pairs';
import { hashOf, withPaymentsSwitch } from './helpers/asset-payments-round';
import { requestExit } from './helpers/asset-payments-outbox';
import { internals } from './helpers/asset-payments-node';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import {
	QUOTE,
	profileForwardWorld,
	rowsApiOf,
	stopB,
	type IProfileForwardWorld
} from './helpers/asset-payments-forward';
import { ChannelState } from '../../src/lightning/channel/types';

const MARK = 'the incoming channel could not write that its host is asked';
const UNWRITTEN = 'the row of the incoming channel could not be written';
const P5 =
	'the outgoing channel of the private splice profile takes no new HTLC now';
const NEVER_OFFERED = 'the outgoing HTLC was never offered';
const TCF = 0x1000 | 7;

const hex = (b: Buffer): string => b.toString('hex');
const declinedSince = (w: IProfileForwardWorld, from: number): string[] =>
	w.logs
		.slice(from)
		.filter((l) => l.action === 'asset_forward_declined')
		.map((l) => String(l.data.reason));
const told = (w: IProfileForwardWorld): string[] =>
	w.ends.map((e) => `${String(e.leg)} ${String(e.outcome)}`);
/** B's row writes of asset_forward keys throw while `when(value)` holds. */
function rowWritesThrow(
	w: IProfileForwardWorld,
	when: (row: Record<string, unknown>) => boolean
): { on: boolean } {
	const flag = { on: true };
	const store = w.B.store as unknown as Record<
		string,
		(...a: unknown[]) => unknown
	>;
	const call = store.saveMetadata.bind(w.B.store);
	store.saveMetadata = (key: unknown, value: unknown): unknown => {
		if (
			flag.on &&
			String(key).startsWith('asset_forward:row:') &&
			when(JSON.parse(String(value)) as Record<string, unknown>)
		)
			throw new Error('store down');
		return call(key, value);
	};
	return flag;
}
/** One forward from the lane by a quote to C's invoice. */
async function forward(
	w: IProfileForwardWorld,
	o: { hold?: boolean } = {}
): Promise<{ paymentHash: Buffer; paymentSecret: Buffer }> {
	const inv = w.invoice(o);
	w.lane.add({ scid: QUOTE, hash: inv.paymentHash, secret: inv.paymentSecret });
	await w.settle();
	await w.settle();
	return inv;
}

describe('Routed asset payments: forwards out over a channel of the private splice profile, pins (#2187 Step 5a, N10 to N20, N34, N37 and N39)', function () {
	this.timeout(60000);
	withAssetOpens();
	const s = scratch('asset-payments-forward-out-pins-2-');
	afterEach(() => s.release());

	it("N10. the ask's row write throws: refused at the mark, 4103, the host unasked", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5 });
			const flag = rowWritesThrow(w, () => true);
			const n0 = w.logs.length;
			w.lane.add({ scid: QUOTE, hash: hashOf(1) });
			await w.settle();
			flag.on = false;
			expect(declinedSince(w, n0)).to.deep.equal([MARK]);
			expect(w.asks.length).to.equal(0);
			expect(w.lane.failed).to.deep.equal([`0 origin 0 code ${TCF}`]);
			w.close();
		});
	});

	it("N11 (v1.1 NIT-8). the taken write throws: refused; the host's never-offered end, kept in memory, is written and told once the store takes it", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5 });
			const flag = rowWritesThrow(w, (row) => row.taken !== undefined);
			const n0 = w.logs.length;
			w.lane.add({ scid: QUOTE, hash: hashOf(2) });
			await w.settle();
			expect(declinedSince(w, n0)).to.deep.equal([UNWRITTEN]);
			expect(w.asks.length).to.equal(1);
			expect(w.lane.failed).to.deep.equal([`0 origin 0 code ${TCF}`]);
			expect(w.endCalls).to.deep.equal([]);
			flag.on = false;
			await w.block();
			expect(told(w)).to.deep.equal(['outgoing never-offered']);
			await w.block();
			expect(w.endCalls.length).to.equal(1);
			w.close();
		});
	});

	it("N12. an ask mark from before a stop: a refusal before the ask (P5, the link cut) tells the host never-offered with the ask's next hop and amount, and the lane's own end", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5 });
			const hash = hashOf(70);
			const id = w.lane.next;
			rowsApiOf(w).put({
				id: `${hex(w.lane.id)}:${id}`,
				state: 'open',
				paymentHash: hash,
				inChannelId: Buffer.from(w.lane.id),
				inHtlcId: id,
				ask: { shortChannelId: w.alias(), amountToForwardMsat: 5_000n }
			});
			w.cut();
			const n0 = w.logs.length;
			w.lane.add({ scid: w.alias(), hash });
			await w.settle();
			expect(declinedSince(w, n0)).to.deep.equal([P5]);
			expect(w.asks.length).to.equal(0);
			expect(w.lane.failed).to.deep.equal([`${id} origin 0 code ${TCF}`]);
			const out = w.ends.find((e) => e.leg === 'outgoing')!;
			expect(out.outcome).to.equal('never-offered');
			expect((out.channelId as Buffer).equals(w.p.channelId)).to.equal(true);
			expect((out.shortChannelId as Buffer).equals(w.alias())).to.equal(true);
			expect(out.valueMsat).to.equal(5_000n);
			const incoming = w.ends.find((e) => e.leg === 'incoming')!;
			expect(incoming.outcome).to.equal('failed');
			expect((incoming.channelId as Buffer).equals(w.lane.id)).to.equal(true);
			w.close();
		});
	});

	it('N13. a host whose prepareForward throws is told nothing', async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5 });
			w.answer.terms = (): unknown => {
				throw new Error('not mine');
			};
			w.lane.add({ scid: QUOTE, hash: hashOf(3) });
			await w.settle();
			await w.block();
			expect(w.lane.failed).to.deep.equal([`0 origin 0 code ${TCF}`]);
			expect(w.endCalls).to.deep.equal([]);
			// Nothing is written for the inbound's end, nor tried.
			expect(
				w.logs.filter((l) => l.action === 'asset_forward_row_failed')
			).to.deep.equal([]);
			w.close();
		});
	});

	it("N14. a refusal after the terms (a carrier of 0) tells the lane's incoming end failed, with the ask's next hop and the value it carried", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5 });
			w.answer.terms = (r): unknown => w.terms(r, { wireAmountMsat: 0n });
			w.lane.add({ scid: QUOTE, hash: hashOf(4) });
			await w.settle();
			const incoming = w.ends.find((e) => e.leg === 'incoming')!;
			expect(incoming.outcome).to.equal('failed');
			expect((incoming.shortChannelId as Buffer).equals(QUOTE)).to.equal(true);
			expect(incoming.valueMsat).to.equal(6_000n);
			w.close();
		});
	});

	it('N15. a settle that waits for the inbound tells the outgoing end once, though the owed pass settles again', async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5 });
			w.lane.state = ChannelState.AWAITING_REESTABLISH;
			await forward(w);
			expect(w.lane.fulfilled).to.deep.equal([]);
			w.lane.state = ChannelState.NORMAL;
			await w.block();
			expect(w.lane.fulfilled.length).to.equal(1);
			expect(
				w.endCalls.filter((e) => e.leg === 'outgoing').map((e) => e.outcome)
			).to.deep.equal(['fulfilled']);
			w.close();
		});
	});

	it('N39. a host without onForwardLegResolved: the row of a settle that waits for the inbound stays while its link does, and the history row carries the outgoing allocations', async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5, legEnds: false });
			w.lane.state = ChannelState.AWAITING_REESTABLISH;
			await forward(w);
			expect(w.lane.fulfilled).to.deep.equal([]);
			expect(w.links().length).to.equal(1);
			expect(w.rows().length).to.equal(1);
			w.lane.state = ChannelState.NORMAL;
			await w.block();
			expect(w.lane.fulfilled.length).to.equal(1);
			expect(w.rows()).to.deep.equal([]);
			const [row] = w.history();
			expect(row.outAllocations?.length).to.equal(1);
			w.close();
		});
	});

	it('N16. the never-offered fail refused by the inbound: the link stays, and the next block fails the inbound (the leg reads closed)', async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5 });
			const inv = w.invoice();
			w.lane.add({
				scid: QUOTE,
				hash: inv.paymentHash,
				secret: inv.paymentSecret
			});
			w.cut();
			await w.settle();
			requestExit(w.B.store, w.p.id);
			w.lane.refuseRemovals = 1;
			await w.block();
			expect(w.lane.failed).to.deep.equal([]);
			expect(w.links()).to.deep.equal(['offered-0 <- F:0']);
			await w.block();
			expect(w.lane.failed).to.deep.equal([`0 origin 0 code ${TCF}`]);
			expect(w.links()).to.deep.equal([]);
			w.close();
		});
	});

	it('N17. a read of the outgoing end that throws fails nothing at a block', async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5 });
			await forward(w, { hold: true });
			const m = w.B.manager as unknown as Record<string, unknown>;
			m.assetPaymentsOfferedEnd = (): never => {
				throw new Error('read down');
			};
			await w.block();
			delete m.assetPaymentsOfferedEnd;
			expect(w.lane.failed).to.deep.equal([]);
			expect(w.links()).to.deep.equal(['offered-0 <- F:0']);
			w.close();
		});
	});

	it('N18 (v1.1 SHOULD-2). a link at an id with no add: a block whose drop does not commit keeps it and fails nothing; the next drops it and fails the inbound back', async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5 });
			const k = w.nextId();
			const id = w.lane.add({ scid: QUOTE, hash: hashOf(80), deliver: false });
			(
				w.B.node as unknown as {
					forwardedHtlcs: Map<
						string,
						{ inChannelId: Buffer; inHtlcId: bigint }
					>;
				}
			).forwardedHtlcs.set(`${w.p.id}:offered-${k}`, {
				inChannelId: Buffer.from(w.lane.id),
				inHtlcId: id
			});
			const store = w.B.store as unknown as Record<string, unknown>;
			let refuse = 1;
			const del = (store.deleteForwardedHtlc as (k: string) => void).bind(
				w.B.store
			);
			store.deleteForwardedHtlc = (key: string): void => {
				if (refuse-- > 0) throw new Error('store down');
				del(key);
			};
			const n0 = w.logs.length;
			await w.block();
			expect(w.links()).to.deep.equal([`offered-${k} <- F:${id}`]);
			expect(w.lane.failed).to.deep.equal([]);
			await w.block();
			delete store.deleteForwardedHtlc;
			expect(w.links()).to.deep.equal([]);
			expect(
				w.logs
					.slice(n0)
					.filter((l) => l.action === 'forward_link_dropped')
					.map((l) => l.data.reason)
			).to.deep.equal([NEVER_OFFERED]);
			expect(w.lane.failed.length).to.equal(1);
			expect(w.lane.failed[0].startsWith(`${id} `)).to.equal(true);
			w.close();
		});
	});

	it("N34 (v1.1 SHOULD-1). a stop after the link and before the outbox add, the inbound gone meanwhile: the restore drops the link by the row's hash as never offered", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5 });
			const inv = w.invoice();
			const k = w.nextId();
			const stop = stopB(w, 'add');
			w.lane.add({
				scid: QUOTE,
				hash: inv.paymentHash,
				secret: inv.paymentSecret
			});
			expect(w.lane.threw).to.deep.equal(['stop']);
			stop.lift();
			// The inbound left its channel meanwhile (taken back by its peer).
			w.lane.htlcs.delete(0n);
			const n0 = w.logs.length;
			let atBuilt: unknown[] = [];
			await w.crash({
				connect: false,
				block: false,
				onBuilt: (): void => {
					atBuilt = w.logs
						.slice(n0)
						.filter((l) => l.action === 'forward_link_dropped')
						.map((l) => [l.data.outKey, l.data.reason]);
				}
			});
			expect(atBuilt).to.deep.equal([
				[`${w.p.id}:offered-${k}`, NEVER_OFFERED]
			]);
			w.close();
		});
	});

	it("N37. an ask mark from before a stop, and the node's HTLC limit refusing the add at its dispatch: the host is told never-offered", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5 });
			const hash = hashOf(71);
			const id = w.lane.next;
			rowsApiOf(w).put({
				id: `${hex(w.lane.id)}:${id}`,
				state: 'open',
				paymentHash: hash,
				inChannelId: Buffer.from(w.lane.id),
				inHtlcId: id,
				ask: { shortChannelId: Buffer.from(QUOTE), amountToForwardMsat: 5_000n }
			});
			const node = w.B.node as unknown as { maxTotalInFlightHtlcs: number };
			const most = node.maxTotalInFlightHtlcs;
			node.maxTotalInFlightHtlcs = -1;
			w.lane.add({ scid: QUOTE, hash });
			await w.settle();
			node.maxTotalInFlightHtlcs = most;
			expect(w.asks.length).to.equal(0);
			expect(w.lane.failed.length).to.equal(1);
			expect(told(w)).to.include('outgoing never-offered');
			w.close();
		});
	});

	it("N19. the channel's info read throwing in the pre-checks refuses P5", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5 });
			const m = w.B.manager as unknown as Record<string, unknown>;
			m.assetPaymentsChannelInfo = (): never => {
				throw new Error('read down');
			};
			const n0 = w.logs.length;
			w.lane.add({ scid: QUOTE, hash: hashOf(5) });
			await w.settle();
			delete m.assetPaymentsChannelInfo;
			expect(declinedSince(w, n0)).to.deep.equal([P5]);
			expect(w.lane.failed).to.deep.equal([`0 origin 0 code ${TCF}`]);
			w.close();
		});
	});

	it('N20. the outgoing channel holding over 1,000 outcomes its host has not taken refuses a quote after its terms', async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5 });
			const m = w.B.manager as unknown as Record<string, unknown>;
			const own = (m.assetPaymentsChannelInfo as (id: Buffer) => unknown).bind(
				w.B.manager
			);
			m.assetPaymentsChannelInfo = (id: Buffer): unknown => ({
				...(own(id) as object),
				undeliveredOutcomes: 1001
			});
			const n0 = w.logs.length;
			w.lane.add({ scid: QUOTE, hash: hashOf(6) });
			await w.settle();
			delete m.assetPaymentsChannelInfo;
			expect(declinedSince(w, n0)).to.deep.equal([
				'the outgoing channel holds 1001 outcomes of asset HTLCs that its host has not taken'
			]);
			expect(internals(w.B.node).currentBlockHeight).to.be.greaterThan(0);
			w.close();
		});
	});
});
