/**
 * #2187 Step 7, contract section 9 with v1.1 (7a): each leg's chain arm in
 * a mixed forward (helpers/asset-payments-mixed.ts), the world on the
 * book, E's height moved with it (v1.1 NIT-7).
 *
 * - C1 (5, 6): E, then B, then C; C's commitment mined and the out stood
 *   in as timed out: nothing at h + 5; at h + 6 E is failed, the ends are
 *   outgoing failed on the chain and incoming failed, the overlay channel
 *   stays NORMAL, no history row.
 * - C2 (5, 6): C, then B, then E; E cut after the overlay add commits, the
 *   overlay out's chain end by the monitor seam: C failed at h + 6, not at
 *   h + 5.
 * - C3: E, then B, then C with C silent: B's profile channel exits at the
 *   out's expiry plus 6, and the overlay channel stays open.
 *
 * Texts are literals. Mutants are listed in the worker's mutants log.
 */
import { expect } from 'chai';
import { scratch } from './helpers/channel-type-pairs';
import { withPaymentsSwitch } from './helpers/asset-payments-round';
import { withAssetForwards, withAssetOpens } from './helpers/auxiliary-nodes';
import {
	PERMISSIVE,
	exitTx,
	outputOfValue,
	standIn
} from './helpers/asset-payments-chain';
import { hex8 } from './helpers/asset-payments-forward-across';
import { mixedWorld } from './helpers/asset-payments-mixed';
import { ChannelState } from '../../src/lightning/channel/types';

const endsOnChain = (ends: Record<string, unknown>[]): string[] =>
	ends.map(
		(e): string =>
			`${String(e.leg)} ${String(e.outcome)} onChain=${String(e.onChain)}`
	);

describe("Routed asset payments: each leg's chain arm in a forward between the overlay and the private splice profile (#2187 Step 7, section 9 with v1.1, C1 to C3)", function () {
	this.timeout(120000);
	withAssetOpens();
	withAssetForwards();
	const s = scratch('asset-payments-mixed-chain-');
	afterEach(() => s.release());

	for (const generation of [5, 6] as const)
		it(`C1 (${generation}). E, then B, then C: the out timed out on the chain fails E at 6 deep, not at 5; the overlay channel stays NORMAL; no history row`, async () => {
			await withPaymentsSwitch(async () => {
				const m = await mixedWorld(s, { generation });
				const { w, book } = m;
				const send = m.eSend({ hold: true });
				await m.settle(4);
				const offered = w.B.manager.assetPaymentsOffered(w.p.channelId)!.htlcs;
				expect(offered.length).to.equal(1);
				const parent = exitTx(w.C.store, w.p.id);
				await book.mine(parent);
				await book.advanceTo(offered[0].cltvExpiry);
				const h = await book.mine(
					standIn(parent, outputOfValue(parent, 1000)),
					PERMISSIVE
				);
				await book.advanceTo(h + 5);
				await m.settle(3);
				expect(m.ePayment(send.hash)).to.equal('PENDING');
				expect(m.overlayHtlcs()).to.deep.equal(['received-0 COMMITTED']);
				expect(w.ends).to.deep.equal([]);
				await book.advanceTo(h + 6);
				await m.settle(4);
				expect(m.ePayment(send.hash)).to.equal('FAILED');
				expect(m.overlayHtlcs()).to.deep.equal([]);
				expect(endsOnChain(w.ends)).to.deep.equal([
					'outgoing failed onChain=true',
					'incoming failed onChain=false'
				]);
				expect(
					w.B.manager.getChannel(m.overlayId)!.getFullState().state
				).to.equal(ChannelState.NORMAL);
				expect(w.rows()).to.deep.equal([]);
				expect(w.history()).to.deep.equal([]);
				m.close();
			});
		});

	for (const generation of [5, 6] as const)
		it(`C2 (${generation}). C, then B, then E, E cut after the overlay add commits: the overlay out's chain end fails C at 6 deep, not at 5`, async () => {
			await withPaymentsSwitch(async () => {
				const m = await mixedWorld(s, { generation });
				const { w, book } = m;
				const add = m.cToE({ hold: true });
				await m.settle(4);
				expect(m.overlayHtlcs()).to.deep.equal(['offered-0 COMMITTED']);
				m.dropE();
				const at = book.tip + 1;
				m.overlayOutOnChain(0n, at);
				await book.advanceTo(at + 5);
				await m.settle(3);
				expect(w.cFailed).to.deep.equal([]);
				expect(w.links()).to.deep.equal([
					`offered-0 <- ${hex8(w.p.channelId)}:${add.id}`
				]);
				await book.advanceTo(at + 6);
				await m.settle(4);
				expect(w.cFailed.map((f) => f.split(' ')[0])).to.deep.equal([
					String(add.id)
				]);
				expect(w.links()).to.deep.equal([]);
				expect(w.history()).to.deep.equal([]);
				m.close();
			});
		});

	it("C3. E, then B, then C with C silent: B's profile channel exits at the out's expiry plus 6, not at 5, and the overlay channel stays open", async () => {
		await withPaymentsSwitch(async () => {
			const m = await mixedWorld(s, { generation: 5 });
			const { w, book } = m;
			const send = m.eSend({ hold: true });
			await m.settle(4);
			const offered = w.B.manager.assetPaymentsOffered(w.p.channelId)!.htlcs;
			expect(offered.length).to.equal(1);
			const expiry = offered[0].cltvExpiry;
			w.cut();
			const exit = (): Buffer | undefined =>
				w.B.store.loadFinalDaemonOpening(w.p.id)?.exitToBroadcast;
			await book.advanceTo(expiry + 5);
			await m.settle(2);
			expect(exit()).to.equal(undefined);
			await book.advanceTo(expiry + 6);
			await m.settle(2);
			expect(exit()).to.not.equal(undefined);
			expect(
				w.B.manager.getChannel(m.overlayId)!.getFullState().state
			).to.equal(ChannelState.NORMAL);
			expect(m.overlayHtlcs()).to.deep.equal(['received-0 COMMITTED']);
			expect(m.ePayment(send.hash)).to.equal('PENDING');
			m.close();
		});
	});
});
