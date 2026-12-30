/**
 * Issue #2398, the other readers of `assetPaymentsReceiving`: what a node
 * does with the HTLCs it receives over a channel of the private splice
 * profile while the chain watcher proves the channel's adopted asset splice
 * again. Ready means one thing for each of them: the channel takes the
 * change, whose round goes now or once the running check proves the splice.
 * The payee C's inclusion read is held (helpers/asset-payments-recheck.ts).
 *
 * - H1: the read itself, connected and with the peer away, and once the
 *   check fails.
 * - H2: a hold settled during the check.
 * - H3: a set whose last part arrives as the check starts.
 * - H4: an asset invoice whose hint ends at the channel's peer.
 * - H5: a restored channel whose first dispatch runs during a check.
 * - G1 guard: such an invoice while the splice is not available.
 *
 * The guard is green on the base too; its control is H4. Texts are
 * literals.
 */
import { expect } from 'chai';
import { scratch } from './helpers/channel-type-pairs';
import { withPaymentsSwitch } from './helpers/asset-payments-round';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import {
	featureBitsOf,
	hintsOf,
	type IHintHopView
} from './helpers/auxiliary-invoice';
import type { ICreateInvoiceOptions } from '../../src/lightning/node/types';
import {
	QUIET,
	expectPaid,
	heldOn,
	mark,
	recheckWorld,
	type IRecheckWorld
} from './helpers/asset-payments-recheck';

/** C's channels still waiting for their first dispatch after a start. */
const awaitingOf = (r: IRecheckWorld): string[] => [
	...(r.w.C.node as unknown as { profileAwaitingRestore: Set<string> })
		.profileAwaitingRestore
];

/** What createInvoice throws for a hint that no asset channel of the node stands behind. */
const REFUSED = (peer: string): string =>
	`ASSET_INVOICE_INVALID extraRoutingHints A routing hint of an asset invoice ends at ${peer}, which has no asset channel with this node that takes HTLCs (extraRoutingHints)`;

/**
 * C's asset invoice with one hint ending at B: its hints and feature bits,
 * or what it threw as "<code> <option> <message>".
 */
function assetInvoice(r: IRecheckWorld): {
	hints?: IHintHopView[][];
	features?: number[];
	refusal?: string;
} {
	const { w } = r;
	try {
		const { bolt11 } = w.C.node.createInvoice({
			amountMsat: 5_000n,
			description: 'an asset invoice',
			assetInvoice: {},
			extraRoutingHints: [
				[
					{
						pubkey: Buffer.from(w.p.nodeIds[w.B.side], 'hex'),
						shortChannelId: Buffer.alloc(8, 3),
						feeBaseMsat: 0,
						feeProportionalMillionths: 0,
						cltvExpiryDelta: 40
					}
				]
			]
		} as unknown as ICreateInvoiceOptions);
		return { hints: hintsOf(bolt11), features: featureBitsOf(bolt11) };
	} catch (e) {
		const err = e as { code?: string; option?: string; message: string };
		return {
			refusal: `${String(err.code)} ${String(err.option)} ${err.message}`
		};
	}
}

/** Start C's 60 second recheck with its read held, inside the caller's turn. */
function startChecking(r: IRecheckWorld): void {
	r.reads.hold(r.w.C.side);
	(
		r.w.C.node as unknown as { chainWatcher: { recheckAllWatches(): void } }
	).chainWatcher.recheckAllWatches();
}

describe('Routed asset payments: receives while the adopted splice is proved again (#2398)', function () {
	this.timeout(90000);
	withAssetOpens();
	const s = scratch('asset-payments-receive-recheck-');
	let r: IRecheckWorld | undefined;
	afterEach(() => {
		r?.w.close();
		r = undefined;
		s.release();
	});

	it('H1 (6). the channel reads ready through the check: now while connected, later with the peer away, neither once the check fails', async () => {
		await withPaymentsSwitch(async () => {
			r = await recheckWorld(s, 'h1');
			const { w, reads } = r;
			const C = w.C.side;
			const receiving = (): unknown =>
				w.C.manager.assetPaymentsReceiving(w.p.channelId);
			const read = (now: boolean, later: boolean): unknown => ({
				now,
				later,
				maxHtlcs: 20
			});
			expect(receiving(), 'proved').to.deep.equal(read(true, false));
			await r.leaveChecking(C);
			expect(receiving(), 'connected').to.deep.equal(read(true, false));
			w.cut();
			expect(receiving(), 'the peer away').to.deep.equal(read(false, true));
			reads.refuse(C);
			await w.settle();
			expect(receiving(), 'a failed check').to.deep.equal(read(false, false));
			reads.prove(C);
			await r.recheck(C);
			expect(receiving(), 'proved again').to.deep.equal(read(false, true));
		});
	});

	it('H2 (6). a hold settled during the check: its fulfil waits, and the payer is paid through once the read answers', async () => {
		await withPaymentsSwitch(async () => {
			r = await recheckWorld(s, 'h2');
			const { w, reads } = r;
			const C = w.C.side;
			const from = mark(w);
			const inv = w.invoice({ hold: true });
			const id = w.lane.add({
				scid: w.alias(),
				hash: inv.paymentHash,
				secret: inv.paymentSecret
			});
			await w.settle();
			expect(heldOn(w, w.C), 'C holds it').to.deep.equal({
				htlcs: 1,
				outbox: 0,
				roundInProgress: false
			});
			await r.leaveChecking(C);
			expect(w.C.node.settleHeldHtlc(inv.paymentHash)).to.equal(true);
			await w.settle();
			expect(heldOn(w, w.C), "C's fulfil waits").to.deep.equal({
				htlcs: 0,
				outbox: 1,
				roundInProgress: false
			});
			expect(w.lane.fulfilled.length).to.equal(from.fulfilled);
			reads.prove(C);
			await w.settle();
			expectPaid(w, from, [id]);
		});
	});

	it('H3 (6). a set whose last part arrives as a check starts: settled, both fulfils waiting for the read', async () => {
		await withPaymentsSwitch(async () => {
			r = await recheckWorld(s, 'h3');
			const { w, reads } = r;
			const C = w.C.side;
			const from = mark(w);
			const inv = w.invoice();
			const part = (): bigint =>
				w.lane.add({
					scid: w.alias(),
					hash: inv.paymentHash,
					secret: inv.paymentSecret,
					amountMsat: 2_500n,
					totalMsat: 5_000n
				});
			const one = part();
			await w.settle();
			expect(heldOn(w, w.C).htlcs, 'C collects the first').to.equal(1);
			w.C.manager.prependOnceListener('htlc:forwarded', (): void =>
				startChecking(r!)
			);
			const two = part();
			await w.settle();
			expect(reads.waiting(C), 'the check runs').to.equal(1);
			expect(w.lane.failed, 'nothing failed back').to.deep.equal([]);
			expect(
				w.C.node.getPayment(inv.paymentHash)?.status,
				"C's record"
			).to.equal('COMPLETED');
			expect(heldOn(w, w.C), 'both fulfils wait').to.deep.equal({
				htlcs: 0,
				outbox: 2,
				roundInProgress: false
			});
			reads.prove(C);
			await w.settle();
			expectPaid(w, from, [one, two]);
		});
	});

	it("H4 (6). an asset invoice whose hint ends at the channel's peer is made through the check with the hints and features of one made before it, connected and with the peer away", async () => {
		await withPaymentsSwitch(async () => {
			r = await recheckWorld(s, 'h4');
			const { w } = r;
			const before = assetInvoice(r);
			expect(before.refusal, 'before the check').to.equal(undefined);
			expect(before.hints!.map((h) => h[0].pubkey)).to.deep.equal([
				w.p.nodeIds[w.B.side]
			]);
			await r.leaveChecking(w.C.side);
			expect(assetInvoice(r), 'connected').to.deep.equal(before);
			w.cut();
			expect(assetInvoice(r), 'the peer away').to.deep.equal(before);
		});
	});

	it('H5 (6). a restored channel whose splice is proved again as its first dispatch runs: the part it holds is dispatched then, not left for a block, whose own check has just begun too', async () => {
		await withPaymentsSwitch(async () => {
			r = await recheckWorld(s, 'h5');
			const { w, reads } = r;
			const C = w.C.side;
			const inv = w.invoice();
			w.lane.add({
				scid: w.alias(),
				hash: inv.paymentHash,
				secret: inv.paymentSecret,
				amountMsat: 2_500n,
				totalMsat: 5_000n
			});
			await w.settle();
			const asked = w.pair.asked[C].length;
			await w.pair.restart(C, { connect: false, fundingLate: true });
			await w.reconnect();
			expect(awaitingOf(r), 'waits for its first dispatch').to.deep.equal([
				w.p.id
			]);
			w.C.manager.once('channel:restore-ready', (): void => startChecking(r!));
			await w.pair.fund(C);
			expect(reads.waiting(C), 'the check runs').to.equal(1);
			expect(w.pair.asked[C].length - asked, 'asked again').to.equal(1);
			expect(awaitingOf(r)).to.deep.equal([]);
			reads.prove(C);
			await w.settle();
			const from = mark(w);
			w.lane.add({
				scid: w.alias(),
				hash: inv.paymentHash,
				secret: inv.paymentSecret,
				amountMsat: 2_500n,
				totalMsat: 5_000n
			});
			await w.settle();
			expect(w.lane.fulfilled.length - from.fulfilled).to.equal(2);
			expect(heldOn(w, w.C)).to.deep.equal(QUIET);
		});
	});

	it("G1 (6) (guard, green at base; control: H4). once the check fails, such an invoice is refused with the hint's own text, during the next check too, until one proves the splice", async () => {
		await withPaymentsSwitch(async () => {
			r = await recheckWorld(s, 'g1');
			const { w, reads } = r;
			const C = w.C.side;
			const refused = { refusal: REFUSED(w.p.nodeIds[w.B.side]) };
			await r.leaveChecking(C);
			reads.refuse(C);
			await w.settle();
			expect(assetInvoice(r), 'a failed check').to.deep.equal(refused);
			await r.leaveChecking(C);
			expect(assetInvoice(r), 'the next one running').to.deep.equal(refused);
			reads.prove(C);
			await w.settle();
			expect(assetInvoice(r).refusal, 'proved').to.equal(undefined);
		});
	});
});
