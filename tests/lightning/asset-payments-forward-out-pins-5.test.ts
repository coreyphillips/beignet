/**
 * #2187 Step 5a: pins of the diff review, in the world of
 * helpers/asset-payments-forward.ts.
 *
 * - N40 (section 4, the retire rule): a plain final inbound's ask mark,
 *   written before a stop that came while the host was asked, survives the
 *   restart while the inbound is held, so a refusal before the ask at its
 *   next delivery tells the host never-offered.
 * - N41 (section 4): the dispatch's refusal of an HTLC asked before a stop
 *   (the node's HTLC limit) tells the host the inbound's own end too.
 *
 * Texts are literals.
 */
import { expect } from 'chai';
import { scratch } from './helpers/channel-type-pairs';
import { hashOf, withPaymentsSwitch } from './helpers/asset-payments-round';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import {
	QUOTE,
	profileForwardWorld,
	rowsApiOf,
	type IProfileForwardWorld
} from './helpers/asset-payments-forward';

const P5 =
	'the outgoing channel of the private splice profile takes no new HTLC now';
const TCF = 0x1000 | 7;

const hex = (b: Buffer): string => b.toString('hex');
const told = (w: IProfileForwardWorld): string[] =>
	w.ends.map((e) => `${String(e.leg)} ${String(e.outcome)}`);
const declinedSince = (w: IProfileForwardWorld, from: number): string[] =>
	w.logs
		.slice(from)
		.filter((l) => l.action === 'asset_forward_declined')
		.map((l) => String(l.data.reason));
/** A plain final inbound's ask mark, as markForwardAsk writes it. */
function askRow(
	w: IProfileForwardWorld,
	id: bigint,
	hash: Buffer,
	scid: Buffer
): string {
	const rowId = `${hex(w.lane.id)}:${id}`;
	rowsApiOf(w).put({
		id: rowId,
		state: 'open',
		paymentHash: hash,
		inChannelId: Buffer.from(w.lane.id),
		inHtlcId: id,
		ask: { shortChannelId: Buffer.from(scid), amountToForwardMsat: 5_000n }
	});
	return rowId;
}

describe('Routed asset payments: forwards out over a channel of the private splice profile, the diff review pins (#2187 Step 5a, N40 and N41)', function () {
	this.timeout(60000);
	withAssetOpens();
	const s = scratch('asset-payments-forward-out-pins-5-');
	afterEach(() => s.release());

	it('N40. an ask mark from before a stop survives the restart while its inbound is held: a refusal before the ask (P5) tells the host never-offered', async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5 });
			const hash = hashOf(70);
			const id = w.lane.add({ scid: w.alias(), hash, deliver: false });
			const rowId = askRow(w, id, hash, w.alias());
			await w.restart();
			expect(rowsApiOf(w).get(rowId)?.ask).to.not.equal(undefined);
			w.cut();
			const n0 = w.logs.length;
			w.lane.redeliver(id);
			await w.settle();
			expect(declinedSince(w, n0)).to.deep.equal([P5]);
			expect(w.asks.length).to.equal(0);
			expect(w.lane.failed).to.deep.equal([`${id} origin 0 code ${TCF}`]);
			expect(told(w)).to.deep.equal([
				'outgoing never-offered',
				'incoming failed'
			]);
			w.close();
		});
	});

	it("N41. the node's HTLC limit refusing at the dispatch an HTLC asked before a stop: the host hears both ends, and the row then retires", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5 });
			const hash = hashOf(71);
			const id = w.lane.next;
			const rowId = askRow(w, id, hash, QUOTE);
			const node = w.B.node as unknown as { maxTotalInFlightHtlcs: number };
			const most = node.maxTotalInFlightHtlcs;
			node.maxTotalInFlightHtlcs = -1;
			w.lane.add({ scid: QUOTE, hash });
			await w.settle();
			node.maxTotalInFlightHtlcs = most;
			expect(w.asks.length).to.equal(0);
			expect(w.lane.failed.length).to.equal(1);
			expect(told(w)).to.deep.equal([
				'outgoing never-offered',
				'incoming failed'
			]);
			await w.block();
			expect(rowsApiOf(w).get(rowId)).to.equal(undefined);
			w.close();
		});
	});
});
