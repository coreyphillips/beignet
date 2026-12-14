/**
 * #2187 Step 5b1: pins for the mutation checks (the worker's
 * mutants-<head>.log names each) across a stop of B, on a forward from C
 * over the profile through B toward the stand-in plain final lane G
 * (helpers/asset-payments-forward.ts, `outLane`).
 *
 * - N19 (section 5): a link on G at G's next id at restore is dropped and
 *   its inbound dispatched again, never failed.
 * - N20 (section 5): the drop's delete refused at a block fails nothing
 *   itself: the owed pass of that block fails the inbound, its out read
 *   failed.
 * - N21 (v1.1 SHOULD-1): after a stop, the close pass writes the resolution
 *   the manager lists, and ends the inbound failed once.
 * - N22 (v1.1 SHOULD-1): the fulfil's resolution write threw, then a stop:
 *   the restore ends the inbound fulfilled by its stored preimage and tells
 *   it at the first block, not inside the restore.
 * - N24 (section 5): the block's drop fails back only a profile inbound: a
 *   plain final inbound's dropped link leaves it as Step 1 does.
 */
import { expect } from 'chai';
import { scratch } from './helpers/channel-type-pairs';
import { preimageOf, withPaymentsSwitch } from './helpers/asset-payments-round';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import {
	cRowOf,
	profileForwardWorld,
	type IProfileForwardWorld
} from './helpers/asset-payments-forward';

const TCF = 0x1000 | 7;
const hex8 = (b: Buffer): string => b.toString('hex').slice(0, 8);
const endsText = (w: IProfileForwardWorld, leg?: string): string[] =>
	w.ends
		.filter((e) => leg === undefined || e.leg === leg)
		.map(
			(e) =>
				`${String(e.leg)} ${String(e.outcome)} ${
					e.channelId ? hex8(e.channelId as Buffer) : '-'
				}`
		);

/** B's row writes that carry `in.resolution` throw until lifted. */
function resolutionWritesThrow(w: IProfileForwardWorld): { lift(): void } {
	const store = w.B.store as unknown as Record<
		string,
		(...a: unknown[]) => unknown
	>;
	const save = store.saveMetadata.bind(w.B.store);
	store.saveMetadata = (
		key: unknown,
		value: unknown,
		...a: unknown[]
	): unknown => {
		if (
			String(key).startsWith('asset_forward:row:') &&
			(JSON.parse(String(value)) as { in?: { resolution?: string } }).in
				?.resolution !== undefined
		)
			throw new Error('store busy');
		return save(key, value, ...a);
	};
	return {
		lift(): void {
			delete store.saveMetadata;
		}
	};
}

describe('Routed asset payments: forwards in over the private splice profile, pins across a stop (#2187 Step 5b1, N19 to N22, N24)', function () {
	this.timeout(60000);
	withAssetOpens();
	const s = scratch('asset-payments-forward-in-pins-3-');
	afterEach(() => s.release());

	it("N19 (section 5). a link on G at G's next id at restore is dropped, its inbound dispatched again at the first channel:restore-ready and asked again, never failed", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5, outLane: true });
			const a = w.cAdd({ scid: w.outLane.alias, preimage: preimageOf(131) });
			await w.settle();
			expect(w.outLane.adds.length).to.equal(1);
			w.outLane.forget(0n);
			await w.crash();
			await w.settle();
			expect(w.cFailed).to.deep.equal([]);
			expect(w.asks.length).to.equal(2);
			expect(w.outLane.adds.length).to.equal(2);
			expect(w.links()).to.deep.equal([
				`offered-0 <- ${hex8(w.p.channelId)}:${a.id}`
			]);
			w.close();
		});
	});

	it("N20 (section 5). the drop's delete refused at a block: the drop fails nothing itself; the owed pass of that block fails C, since G reads it failed, and the host hears the outgoing end failed once", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5, outLane: true });
			const a = w.cAdd({ scid: w.outLane.alias, preimage: preimageOf(132) });
			await w.settle();
			w.outLane.forget(0n);
			const recovery = (
				w.B.node as unknown as {
					recovery: {
						commit: (input: { mutations: { type: string }[] }) => unknown;
					};
				}
			).recovery;
			const commit = recovery.commit.bind(recovery);
			recovery.commit = (input): unknown =>
				input.mutations.map((m) => m.type).join(',') === 'delete_forwarded_htlc'
					? { committed: false, error: new Error('stop'), released: [] }
					: commit(input);
			await w.block();
			await w.settle();
			expect(w.cFailed).to.deep.equal([`${a.id} origin 0 code ${TCF}`]);
			expect(endsText(w, 'outgoing')).to.deep.equal([
				`outgoing failed ${hex8(w.outLane.id)}`
			]);
			w.close();
		});
	});

	it('N21 (v1.1 SHOULD-1). C cut, the fail admitted with its resolution write throwing, a stop: the close pass writes the resolution the manager lists; C fails; the incoming end failed once', async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5, outLane: true });
			const a = w.cAdd({ scid: w.outLane.alias, preimage: preimageOf(133) });
			await w.settle();
			w.cut();
			const spy = resolutionWritesThrow(w);
			w.outLane.fail(0n);
			spy.lift();
			expect(
				(cRowOf(w, a.id)?.in as { resolution?: string } | undefined)?.resolution
			).to.equal(undefined);
			await w.crash({ connect: false });
			expect(
				(cRowOf(w, a.id)?.in as { resolution?: string } | undefined)?.resolution
			).to.equal('fail');
			await w.reconnect();
			expect(w.cFailed.length).to.equal(1);
			await w.block();
			await w.block();
			expect(endsText(w, 'incoming')).to.deep.equal([
				`incoming failed ${hex8(w.p.channelId)}`
			]);
			w.close();
		});
	});

	it("N22 (v1.1 SHOULD-1). the fulfil's resolution write threw, then a stop: the restore ends the inbound fulfilled by its stored preimage, told at the first block and not inside the restore", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5, outLane: true });
			const preimage = preimageOf(134);
			const a = w.cAdd({ scid: w.outLane.alias, preimage });
			await w.settle();
			const spy = resolutionWritesThrow(w);
			// A stop between the round's secured write and its deferred pass
			// (#2187 Step 7, 7c, v1.1 MUST-3): the round completes, and only
			// the round's own close pass is kept from running here; the
			// crash's build registers its own.
			w.B.manager.removeAllListeners(
				'channel:asset-round-irrevocable' as never
			);
			w.outLane.fulfil(0n, preimage);
			await w.settle();
			spy.lift();
			expect(w.cFulfilled).to.deep.equal([`${a.id} ${hex8(preimage)}`]);
			expect(
				(cRowOf(w, a.id)?.in as { resolution?: string } | undefined)?.resolution
			).to.equal(undefined);
			const told = w.ends.length;
			let atRestore = -1;
			let ended: unknown;
			await w.crash({
				connect: false,
				onBuilt: (): void => {
					atRestore = w.ends.length;
					ended = (cRowOf(w, a.id)?.in as { ended?: string } | undefined)
						?.ended;
				}
			});
			expect(atRestore).to.equal(told);
			expect(ended).to.equal('fulfilled');
			expect(endsText(w, 'incoming')).to.deep.equal([
				`incoming fulfilled ${hex8(w.p.channelId)}`
			]);
			w.close();
		});
	});

	it("N24 (section 5). the lane F toward G with its link at G's next id at a block: the link dropped and F's HTLC left as Step 1 leaves it, not failed", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5, outLane: true });
			w.lane.add({ scid: w.outLane.alias, hash: Buffer.alloc(32, 0x24) });
			await w.settle();
			expect(w.outLane.adds.map((a) => a.answer)).to.deep.equal(['ok']);
			expect(w.links()).to.deep.equal(['offered-0 <- F:0']);
			w.outLane.forget(0n);
			await w.block();
			await w.settle();
			expect(w.links()).to.deep.equal([]);
			expect(w.lane.failed).to.deep.equal([]);
			w.close();
		});
	});
});
