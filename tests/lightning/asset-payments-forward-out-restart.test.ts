/**
 * #2187 Step 5a, contract section 16 with v1.1: stops of B with a forward
 * from the lane F out over an asset channel of the private splice profile
 * in flight (helpers/asset-payments-forward.ts).
 *
 * - R1 (v1.1 MUST-2, MUST-6): B stops after the row and before the link
 *   (the link's commit throws "stop"); at start the row's out is ended
 *   never-offered, nothing appended and the host not called inside the
 *   restore; F delivered again goes out under the same id, C paid once,
 *   and the host, down at start, hears the outgoing leg once, fulfilled.
 * - R2 (v1.1 MUST-2, MUST-6): B stops after the link and before the outbox
 *   add (the add throws "stop"); the restart drops the link before the
 *   channel resumes; the same tail.
 * - R3: B crashes after the outbox add, before its round: sent under the
 *   same id after the restart, F fulfilled.
 * - R4: C's fulfil delivery unacked at B's crash: at start, before any peer
 *   connects, the preimage and F fulfilled, and no failure read meanwhile.
 *
 * Texts are literals. Mutants are listed in the worker's mutants log (the
 * worker's mutants-<head>.log names each).
 */
import { expect } from 'chai';
import { createHash } from 'crypto';
import { scratch } from './helpers/channel-type-pairs';
import { ASSET, withPaymentsSwitch } from './helpers/asset-payments-round';
import { internals } from './helpers/asset-payments-node';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import {
	QUOTE,
	endText,
	offeredEndOf,
	outboxCount,
	profileForwardWorld,
	stopB,
	type IProfileForwardWorld
} from './helpers/asset-payments-forward';
import type { LightningNode } from '../../src/lightning/node/lightning-node';

const NEVER_OFFERED = 'the outgoing HTLC was never offered';

const json = (v: unknown): string =>
	JSON.stringify(v, (_k, x) =>
		typeof x === 'bigint'
			? String(x)
			: x && x.type === 'Buffer'
			? 'buf:' + Buffer.from(x.data).toString('hex')
			: x
	);
const plain = (v: unknown): unknown => JSON.parse(json(v));
const hex = (b: Buffer): string => b.toString('hex');
const hex8 = (b: Buffer): string => b.toString('hex').slice(0, 8);
const storedLinks = (w: IProfileForwardWorld): string[] =>
	w.B.store.loadAllForwardedHtlcs().map((l) => l.outKey.split(':')[1]);
const linksOf = (node: LightningNode): string[] =>
	[
		...(
			node as unknown as { forwardedHtlcs: Map<string, unknown> }
		).forwardedHtlcs.keys()
	].map((k) => k.split(':')[1]);

/**
 * The shared tail of R1 and R2 after the restart: F delivered again goes
 * out under the same id, C is paid once, and once the host is up it hears
 * the outgoing leg once, fulfilled, with its allocations.
 */
async function tail(
	w: IProfileForwardWorld,
	k: bigint,
	hash: Buffer
): Promise<void> {
	w.lane.redeliver(0n);
	expect(w.links()).to.deep.equal([`offered-${k} <- F:0`]);
	await w.settle();
	await w.settle();
	expect(w.lane.fulfilled.length).to.equal(1);
	expect(w.lane.failed).to.deep.equal([]);
	expect(w.pair.received[w.C.side]).to.deep.equal([hex8(hash)]);
	w.endsDown.value = false;
	await w.block();
	const out = w.ends.filter((e) => e.leg === 'outgoing');
	expect(out.map((e) => e.outcome)).to.deep.equal(['fulfilled']);
	expect(plain(out[0].allocations)).to.deep.equal(
		plain([{ assetId: ASSET, units: 7n }])
	);
	expect(w.rows()).to.deep.equal([]);
}

describe('Routed asset payments: stops with a forward out over a channel of the private splice profile (#2187 Step 5a, section 16 with v1.1, R1 to R4)', function () {
	this.timeout(60000);
	withAssetOpens();
	const s = scratch('asset-payments-forward-out-restart-');
	afterEach(() => s.release());

	it('R1 (v1.1 MUST-2, MUST-6). a stop after the row and before the link: at start the row is ended never-offered with nothing appended and the host not called inside the restore; F delivered again goes out under the same id, C paid once, the host hearing the outgoing leg once, fulfilled', async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5 });
			const inv = w.invoice();
			const k = w.nextId();
			const appended = outboxCount(w);
			const stop = stopB(w, 'link');
			w.lane.add({
				scid: QUOTE,
				hash: inv.paymentHash,
				secret: inv.paymentSecret
			});
			expect(w.lane.threw).to.deep.equal(['stop']);
			expect(w.rows().map((r) => r.row.out?.htlcId)).to.deep.equal([String(k)]);
			expect(storedLinks(w)).to.deep.equal([]);
			expect(outboxCount(w)).to.equal(appended);
			stop.lift();
			w.endsDown.value = true;
			const calls = w.endCalls.length;
			let atBuilt = -1;
			await w.crash({
				onBuilt: (): void => {
					atBuilt = w.endCalls.length;
				}
			});
			// Section 2 with v1.1 MUST-2: recorded at restore, told at a block.
			expect(atBuilt).to.equal(calls);
			const rows = w.rows();
			expect(rows.length).to.equal(1);
			expect(rows[0].row.out!.ended).to.equal('never-offered');
			expect(outboxCount(w)).to.equal(appended);
			expect(w.nextId()).to.equal(k);
			expect(w.ends).to.deep.equal([]);
			await tail(w, k, inv.paymentHash);
			w.close();
		});
	});

	it('R2 (v1.1 MUST-2, MUST-6). a stop after the link and before the outbox add: the restart drops the link before the channel resumes, forward_link_dropped; F delivered again goes out under the same id, C paid once, the host hearing the outgoing leg once, fulfilled', async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5 });
			const inv = w.invoice();
			const k = w.nextId();
			const appended = outboxCount(w);
			const stop = stopB(w, 'add');
			w.lane.add({
				scid: QUOTE,
				hash: inv.paymentHash,
				secret: inv.paymentSecret
			});
			expect(w.lane.threw).to.deep.equal(['stop']);
			expect(storedLinks(w)).to.deep.equal([`offered-${k}`]);
			expect(outboxCount(w)).to.equal(appended);
			stop.lift();
			w.endsDown.value = true;
			const n0 = w.logs.length;
			let atBuilt: string[] = ['not built'];
			await w.crash({
				connect: false,
				onBuilt: (node: LightningNode): void => {
					atBuilt = linksOf(node);
				}
			});
			expect(atBuilt, 'gone before the channel resumes').to.deep.equal([]);
			expect(
				w.logs
					.slice(n0)
					.filter((l) => l.action === 'forward_link_dropped')
					.map((l) => [l.data.outKey, l.data.reason])
			).to.deep.equal([[`${w.p.id}:offered-${k}`, NEVER_OFFERED]]);
			expect(storedLinks(w)).to.deep.equal([]);
			expect(w.rows().map((r) => r.row.out?.ended)).to.deep.equal([
				'never-offered'
			]);
			await w.reconnect();
			await tail(w, k, inv.paymentHash);
			w.close();
		});
	});

	it('R3. a crash after the outbox add and before its round: after the restart the outbox sends it under the same id, and F is fulfilled', async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5 });
			const inv = w.invoice();
			const k = w.nextId();
			const appended = outboxCount(w);
			w.lane.add({
				scid: QUOTE,
				hash: inv.paymentHash,
				secret: inv.paymentSecret
			});
			expect(outboxCount(w)).to.equal(appended + 1);
			// The restart keeps the link and the outbox add; the round goes
			// once the peer is back.
			await w.crash({ connect: false });
			expect(w.links()).to.deep.equal([`offered-${k} <- F:0`]);
			expect(w.lane.fulfilled).to.deep.equal([]);
			await w.reconnect();
			await w.settle();
			await w.settle();
			expect(outboxCount(w)).to.equal(appended + 1);
			expect((w.pair.asked[w.C.side][0] as { htlcId: bigint }).htlcId).to.equal(
				k
			);
			expect(w.lane.fulfilled.length).to.equal(1);
			expect(w.pair.received[w.C.side]).to.deep.equal([hex8(inv.paymentHash)]);
			expect(w.links()).to.deep.equal([]);
			w.close();
		});
	});

	it("R4. C's fulfil delivery unacked at B's crash: at start, before any peer connects, the preimage and then F fulfilled; no failure read meanwhile", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5 });
			const inv = w.invoice();
			const k = w.nextId();
			const node = internals(w.B.node) as unknown as Record<string, unknown>;
			node.handleHtlcFulfilled = (): never => {
				throw new Error('consumer down');
			};
			w.lane.add({
				scid: QUOTE,
				hash: inv.paymentHash,
				secret: inv.paymentSecret
			});
			await w.settle();
			await w.settle();
			// #2187 Step 6b (section 7, NOTE-5): the answer carries the
			// delivery's preimage, C's own for the hash.
			const preimage = internals(w.C.node).preimages.get(
				inv.paymentHash.toString('hex')
			)!;
			expect(
				createHash('sha256').update(preimage).digest().equals(inv.paymentHash)
			).to.equal(true);
			const undelivered = offeredEndOf(
				w.B.manager,
				w.p.channelId,
				k,
				inv.paymentHash
			);
			expect(endText(undelivered)).to.equal(
				`fulfil-undelivered ${hex8(preimage)}`
			);
			expect(undelivered?.preimage).to.deep.equal(preimage);
			expect(w.lane.fulfilled).to.deep.equal([]);
			expect(w.lane.failed).to.deep.equal([]);
			// The start pass's deliveries run once the node is built, before any
			// peer connects (a block of the test chain's header is held off).
			await w.crash({ connect: false, block: false });
			await w.settle();
			expect(
				[
					internals(w.B.node).preimages.has(hex(inv.paymentHash)),
					w.lane.fulfilled.length,
					w.lane.failed.length
				].join(' ')
			).to.equal('true 1 0');
			await w.reconnect();
			await w.block();
			expect(w.lane.fulfilled.length).to.equal(1);
			expect(w.lane.failed).to.deep.equal([]);
			expect(w.links()).to.deep.equal([]);
			w.close();
		});
	});
});
