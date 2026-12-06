/**
 * #2187 Step 5a: pins the mutation checks asked for, for forwards out over
 * an asset channel of the private splice profile (the worker's
 * mutants-<head>.log names each), in the world of
 * helpers/asset-payments-forward.ts.
 *
 * - N1: the restore ends a row with no link before any block (section 2).
 * - N2: an incoming end held alone keeps its row (v1.1 MUST-1).
 * - N3: a row whose link is gone while its add is offered is kept unended.
 * - N4: so is one whose peer fulfil is not yet delivered (section 2).
 * - N5: a settle whose row write threw is ended fulfilled at the next block
 *   (v1.1 MUST-1, MUST-5), and N6 a fail, failed.
 * - N7: a host that calls back into the node is told each end once (v1.1
 *   SHOULD-3).
 * - N8: each pass starts behind the last end tried (section 8).
 * - N9: a row whose out names the key of another forward's link is closed.
 * - N36 (v1.1 MUST-2): a placement drops an untold never-offered end of an
 *   earlier try.
 *
 * Texts are literals.
 */
import { expect } from 'chai';
import { scratch } from './helpers/channel-type-pairs';
import {
	ASSET,
	hashOf,
	withPaymentsSwitch
} from './helpers/asset-payments-round';
import { internals } from './helpers/asset-payments-node';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import {
	QUOTE,
	profileForwardWorld,
	rowsApiOf,
	rowsOf,
	stopB,
	type IProfileForwardWorld
} from './helpers/asset-payments-forward';
import type { LightningNode } from '../../src/lightning/node/lightning-node';

const P9 = 'asset_forward_row_failed';

const nodeB = (
	w: IProfileForwardWorld
): Record<string, (...a: unknown[]) => unknown> =>
	internals(w.B.node) as unknown as Record<
		string,
		(...a: unknown[]) => unknown
	>;
const hooksOf = (node: LightningNode): Record<string, unknown> =>
	(node as unknown as { auxiliaryChannels: Record<string, unknown> })
		.auxiliaryChannels;
/** B's asset_forward writes throw while `down.value`. */
function rowWritesDown(w: IProfileForwardWorld): { value: boolean } {
	const down = { value: false };
	const store = w.B.store as unknown as Record<
		string,
		(...a: unknown[]) => unknown
	>;
	for (const name of ['saveMetadata', 'deleteMetadata']) {
		const call = store[name].bind(w.B.store);
		store[name] = (key: unknown, ...a: unknown[]): unknown => {
			if (down.value && String(key).startsWith('asset_forward:'))
				throw new Error('store down');
			return call(key, ...a);
		};
	}
	return down;
}
/** The ends the host took, as "<leg> <outcome>". */
const told = (w: IProfileForwardWorld): string[] =>
	w.ends.map((e) => `${String(e.leg)} ${String(e.outcome)}`);
/** Remove the link of B's outgoing HTLC `k`, in memory and on disk. */
function dropLinkByHand(w: IProfileForwardWorld, k: bigint): void {
	const key = `${w.p.id}:offered-${k}`;
	(
		w.B.node as unknown as { forwardedHtlcs: Map<string, unknown> }
	).forwardedHtlcs.delete(key);
	w.B.store.deleteForwardedHtlc(key);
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

describe('Routed asset payments: forwards out over a channel of the private splice profile, pins (#2187 Step 5a, N1 to N9 and N36)', function () {
	this.timeout(60000);
	withAssetOpens();
	const s = scratch('asset-payments-forward-out-pins-');
	afterEach(() => s.release());

	it('N1 (section 2, v1.1 MUST-2). a stop between the row and the link: the restore ends the row never offered before any block runs', async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5 });
			const inv = w.invoice();
			const stop = stopB(w, 'link');
			w.lane.add({
				scid: QUOTE,
				hash: inv.paymentHash,
				secret: inv.paymentSecret
			});
			stop.lift();
			let atBuilt = '';
			await w.crash({
				connect: false,
				block: false,
				onBuilt: (): void => {
					atBuilt = rowsOf(w.B.store)
						.map((r) => String(r.row.out?.ended))
						.join(',');
				}
			});
			expect(atBuilt).to.equal('never-offered');
			w.close();
		});
	});

	it('N2 (v1.1 MUST-1). the host takes the outgoing end and refuses the incoming one: the row stays after the link goes, and is told and gone once the host takes it', async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5 });
			const hooks = hooksOf(w.B.node);
			let incomingDown = true;
			hooks.onForwardLegResolved = (e: Record<string, unknown>): void => {
				if (incomingDown && e.leg === 'incoming')
					throw new Error('incoming down');
				w.ends.push(e);
			};
			await forward(w);
			expect(w.lane.fulfilled.length).to.equal(1);
			expect(w.links()).to.deep.equal([]);
			expect(told(w)).to.deep.equal(['outgoing fulfilled']);
			expect(w.rows().map((r) => Object.keys(r.row.ends ?? {}))).to.deep.equal([
				['incoming']
			]);
			await w.block();
			expect(w.rows().length).to.equal(1);
			incomingDown = false;
			await w.block();
			expect(told(w)).to.deep.equal([
				'outgoing fulfilled',
				'incoming fulfilled'
			]);
			expect(w.rows()).to.deep.equal([]);
			w.close();
		});
	});

	for (const legEnds of [true, false])
		it(`N3 (section 2). a row whose link is gone while its add is offered is kept unended at a block, and nothing is told (${
			legEnds
				? 'a host that takes leg ends'
				: 'a host without onForwardLegResolved'
		})`, async () => {
			await withPaymentsSwitch(async () => {
				const w = await profileForwardWorld(s, { generation: 5, legEnds });
				const k = w.nextId();
				await forward(w, { hold: true });
				dropLinkByHand(w, k);
				const before = w.endCalls.length;
				await w.block();
				const rows = w.rows();
				expect(rows.length).to.equal(1);
				expect(rows[0].row.out!.ended).to.equal(undefined);
				expect(w.endCalls.length).to.equal(before);
				w.close();
			});
		});

	it("N4 (section 2). a row whose link is gone while its peer's fulfil is not yet delivered is kept unended at a block", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5 });
			const k = w.nextId();
			const node = nodeB(w);
			node.handleHtlcFulfilled = (): never => {
				throw new Error('consumer down');
			};
			await forward(w);
			dropLinkByHand(w, k);
			const before = w.endCalls.length;
			await w.block();
			const rows = w.rows();
			expect(rows.length).to.equal(1);
			expect(rows[0].row.out!.ended).to.equal(undefined);
			expect(w.endCalls.length).to.equal(before);
			delete node.handleHtlcFulfilled;
			w.close();
		});
	});

	it("N5 (v1.1 MUST-1, MUST-5). the settle's row writes throw (P9) and F is still fulfilled; the next block ends the leg fulfilled and tells the host so", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5 });
			const inv = await forward(w, { hold: true });
			const down = rowWritesDown(w);
			down.value = true;
			const n0 = w.logs.length;
			expect(w.C.node.settleHeldHtlc(inv.paymentHash)).to.equal(true);
			await w.settle();
			await w.settle();
			down.value = false;
			expect(w.lane.fulfilled.length).to.equal(1);
			expect(
				w.logs.slice(n0).filter((l) => l.action === P9).length
			).to.be.greaterThan(0);
			expect(w.rows().map((r) => r.row.out?.ended)).to.deep.equal([undefined]);
			// The rows in memory change only once the store's write returns.
			expect(
				rowsApiOf(w).get(`${w.lane.id.toString('hex')}:0`)?.out
			).to.not.have.property('ended');
			expect(told(w)).to.deep.equal([]);
			await w.block();
			expect(told(w)).to.deep.equal(['outgoing fulfilled']);
			expect(w.rows()).to.deep.equal([]);
			w.close();
		});
	});

	it("N6 (v1.1 MUST-1, MUST-5). the fail's row writes throw (P9) and F is still failed; the next block ends the leg failed and tells the host so", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5 });
			const inv = await forward(w, { hold: true });
			const down = rowWritesDown(w);
			down.value = true;
			const n0 = w.logs.length;
			expect(w.C.node.cancelHeldHtlc(inv.paymentHash)).to.not.equal(false);
			await w.settle();
			await w.settle();
			down.value = false;
			expect(w.lane.failed.length).to.equal(1);
			expect(
				w.logs.slice(n0).filter((l) => l.action === P9).length
			).to.be.greaterThan(0);
			expect(told(w)).to.deep.equal([]);
			await w.block();
			expect(told(w)).to.deep.equal(['outgoing failed']);
			expect(w.rows()).to.deep.equal([]);
			w.close();
		});
	});

	it('N7 (v1.1 SHOULD-3). a host whose call tells the ends again is told each end once', async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5 });
			const hooks = hooksOf(w.B.node);
			let inner = false;
			hooks.onForwardLegResolved = (e: Record<string, unknown>): void => {
				w.endCalls.push(e);
				if (!inner) {
					inner = true;
					try {
						nodeB(w).tellForwardLegEnds();
					} finally {
						inner = false;
					}
				}
				w.ends.push(e);
			};
			await forward(w);
			expect(w.lane.fulfilled.length).to.equal(1);
			const calls = w.endCalls.map(
				(e) => `${String(e.leg)} ${String(e.outcome)}`
			);
			expect(calls.sort()).to.deep.equal([
				'incoming fulfilled',
				'outgoing fulfilled'
			]);
			w.close();
		});
	});

	it("N36 (v1.1 MUST-2). a restored row's untold never-offered end is dropped when the inbound is placed again: the host, back while the second try is in flight, hears no never-offered", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5 });
			const inv = w.invoice({ hold: true });
			const stop = stopB(w, 'link');
			w.lane.add({
				scid: QUOTE,
				hash: inv.paymentHash,
				secret: inv.paymentSecret
			});
			stop.lift();
			w.endsDown.value = true;
			await w.crash();
			w.lane.redeliver(0n);
			await w.settle();
			await w.settle();
			expect(w.links().length).to.equal(1);
			w.endsDown.value = false;
			await w.block();
			expect(told(w)).to.deep.equal([]);
			expect(w.C.node.settleHeldHtlc(inv.paymentHash)).to.equal(true);
			await w.settle();
			await w.settle();
			expect(told(w).sort()).to.deep.equal([
				'incoming fulfilled',
				'outgoing fulfilled'
			]);
			w.close();
		});
	});

	it("N9 (section 2). a row whose out names the key of another forward's link is ended never offered at a block; the live forward is untouched", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5 });
			const k = w.nextId();
			const live = await forward(w, { hold: true });
			rowsApiOf(w).put({
				id: `${w.lane.id.toString('hex')}:9`,
				state: 'open',
				paymentHash: hashOf(51),
				inChannelId: Buffer.from(w.lane.id),
				inHtlcId: 9n,
				out: {
					channelId: Buffer.from(w.p.channelId),
					htlcId: k,
					shortChannelId: Buffer.from(QUOTE),
					amountToForwardMsat: 5_000n,
					incomingValueMsat: 6_000n,
					wireAmountMsat: 1_000_000n,
					allocations: [{ assetId: ASSET, units: 7n }]
				}
			});
			await w.block();
			expect(
				w.ends.map((e) => `${String(e.incomingHtlcId)} ${String(e.outcome)}`)
			).to.deep.equal(['9 never-offered']);
			expect(w.rows().map((r) => r.key.split(':').pop())).to.deep.equal(['0']);
			expect(w.links()).to.deep.equal([`offered-${k} <- F:0`]);
			expect(w.C.node.settleHeldHtlc(live.paymentHash)).to.equal(true);
			await w.settle();
			await w.settle();
			expect(w.lane.fulfilled.length).to.equal(1);
			w.close();
		});
	});

	it('N8 (section 8). with eighteen ends refused, each pass starts behind the last end tried: three passes try every end', async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5 });
			w.endsDown.value = true;
			w.answer.terms = (r): unknown => w.terms(r, { wireAmountMsat: 0n });
			for (let i = 0; i < 9; i++) {
				w.lane.add({ scid: QUOTE, hash: hashOf(60 + i) });
				await w.settle();
			}
			const c0 = w.endCalls.length;
			for (let i = 0; i < 3; i++) await w.block();
			const tried = new Set(
				w.endCalls
					.slice(c0)
					.map((e) => `${String(e.incomingHtlcId)} ${String(e.leg)}`)
			);
			expect(tried.size).to.equal(18);
			w.close();
		});
	});
});
