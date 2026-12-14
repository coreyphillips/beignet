/**
 * #2187 Step 6a: pins of the mutation check's survivors in a forward's
 * rows (the worker's mutants-<head>.log names each), on 5a's lane world
 * and 5b2's `acrossWorld` with the test chain
 * (helpers/asset-payments-chain.ts).
 *
 * - K18 (section 5): the out's end read throwing once as B fails the
 *   lane's inbound back at 6 deep: the close pass at the next block ends
 *   the out failed, on the chain, not never offered.
 * - K19 (section 6): F5 with a host without onForwardLegResolved, so it
 *   takes no forward: B's fulfil of C's HTLC is admitted after ch1's exit,
 *   and the row, asked and not taken, retires once this node's resolution
 *   is known.
 *
 * Texts are literals.
 */
import { expect } from 'chai';
import { scratch } from './helpers/channel-type-pairs';
import { preimageOf, withPaymentsSwitch } from './helpers/asset-payments-round';
import { changeText, outboxOf } from './helpers/asset-payments-outbox';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import { profileForwardWorld } from './helpers/asset-payments-forward';
import {
	OUT_CARRIER,
	acrossWorld
} from './helpers/asset-payments-forward-across';
import {
	PERMISSIVE,
	exitTx,
	onChainWorld,
	outputOfValue,
	standIn
} from './helpers/asset-payments-chain';

const endsOf = (ends: Record<string, unknown>[]): string[] =>
	ends.map(
		(e) => `${String(e.leg)} ${String(e.outcome)} onChain=${String(e.onChain)}`
	);
const exited = (
	store: {
		loadFinalDaemonOpening(id: string): { exitToBroadcast?: Buffer } | null;
	},
	id: string
): boolean => !!store.loadFinalDaemonOpening(id)?.exitToBroadcast;

describe('Routed asset payments: pins of the Step 6a forward rows (#2187 Step 6a, K18 and K19)', function () {
	this.timeout(90000);
	withAssetOpens();
	const s = scratch('asset-payments-chain-pins-4-');
	let close: (() => void) | undefined;
	afterEach(() => {
		close?.();
		close = undefined;
		s.release();
	});

	// N8 (the close pass reads timed-out as never offered).
	it("K18. the out's end read throwing once as the lane's inbound fails back at 6 deep: the next block's close pass ends the out failed, onChain", async () => {
		await withPaymentsSwitch(async () => {
			const { w, book } = await onChainWorld((beforeRestore) =>
				profileForwardWorld(s, { generation: 5, beforeRestore })
			);
			close = (): void => w.close();
			const inv = w.invoice({ hold: true });
			w.lane.add({
				scid: w.alias(),
				hash: inv.paymentHash,
				secret: inv.paymentSecret
			});
			await w.settle();
			const E = w.B.manager.assetPaymentsOffered(w.p.channelId)!.htlcs[0]
				.cltvExpiry;
			const parent = exitTx(w.C.store, w.p.id);
			await book.mine(parent);
			await book.advanceTo(E);
			const h = await book.mine(
				standIn(parent, outputOfValue(parent, 1000)),
				PERMISSIVE
			);
			await book.advanceTo(h + 5);
			// The read the fail back's out end makes throws once.
			const m = w.B.manager as unknown as Record<
				string,
				(...a: unknown[]) => unknown
			>;
			const read = m.assetPaymentsOfferedEnd.bind(w.B.manager);
			let thrown = 0;
			m.assetPaymentsOfferedEnd = (...a: unknown[]): unknown => {
				if (
					!thrown &&
					String(new Error().stack).includes('endProfileOutFailed')
				) {
					thrown++;
					throw new Error('test: end read down');
				}
				return read(...a);
			};
			await book.advanceTo(h + 6);
			expect(thrown).to.equal(1);
			expect(w.lane.failed.map((f) => f.split(' ')[0])).to.deep.equal(['0']);
			expect(endsOf(w.ends)).to.not.include('outgoing failed onChain=true');
			await book.advanceTo(h + 7);
			expect(endsOf(w.ends)).to.include('outgoing failed onChain=true');
			expect(
				endsOf(w.ends).filter((e) => e.startsWith('outgoing'))
			).to.have.length(1);
		});
	});

	// I5 (a row the host did not take waits for an end).
	it("K19. F5 with a host without leg ends: B's fulfil of C's HTLC is admitted after ch1's exit, and the row, asked and not taken, retires", async () => {
		await withPaymentsSwitch(async () => {
			const { w, book } = await onChainWorld((beforeRestore) =>
				acrossWorld(s, { generation: 5, beforeRestore, legEnds: false })
			);
			close = (): void => w.close();
			const preimage = preimageOf(206);
			const add = w.cAdd({ scid: w.second.alias(), preimage });
			expect(add.ok).to.equal(true);
			await w.settle();
			// B's host has no onForwardLegResolved: the row is asked, not taken.
			expect(
				w.rows().map((r) => `ask=${!!r.row.ask} taken=${!!r.row.taken}`)
			).to.deep.equal(['ask=true taken=false']);
			await book.advanceTo(add.outgoingCltv + 6);
			expect(exited(w.B.store, w.second.id), 'ch2 exits').to.equal(true);
			const ch2 = exitTx(w.B.store, w.second.id);
			await book.mine(ch2);
			await book.advanceTo(add.cltv - 18);
			expect(exited(w.B.store, w.p.id), 'ch1 exits').to.equal(true);
			const h = await book.mine(
				standIn(ch2, outputOfValue(ch2, Number(OUT_CARRIER / 1000n)), {
					preimage
				}),
				PERMISSIVE
			);
			await book.advanceTo(h + 1);
			expect(
				outboxOf(w.B.store, w.p.id).entries.map((e) => changeText(e.change))
			).to.include(`fulfill ${add.id}`);
			await book.advanceTo(h + 3);
			expect(w.rows()).to.deep.equal([]);
		});
	});
});
