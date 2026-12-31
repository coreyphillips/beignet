/**
 * Issue #2398: a forward into a channel of the private splice profile while
 * the chain watcher proves the channel's adopted asset splice again. The
 * channel is listed usable through that check (#2304), so the forward is
 * taken: its add waits in the outbox, with nothing signed on the old proof,
 * and goes once the check's own read answers. The checks are the watcher's,
 * through the real coordinator, with B's inclusion read held open
 * (helpers/asset-payments-recheck.ts).
 *
 * - R1 (5, 6): the 60 second recheck, at the same height; a payment of the
 *   lane F naming B's alias.
 * - R2 (6): the check a new block starts.
 * - R3 (6): a quote: the host asked once, the pre-check after its terms.
 * - R4 (6): an asset payment of the overlay, E to C, in the mixed world.
 * - R5 (6) guard: the incoming leg's own channel proved again, C to E: the
 *   forward is placed, and B's fulfil to C waits for the check.
 * - G1 (6) guard: what still refuses at once during a check, one at a time.
 * - G2 (6) guard: a splice mined but not locked, while its check runs.
 *
 * The guards are green on the base too; their control is R1. Texts are
 * literals.
 */
import { expect } from 'chai';
import { scratch } from './helpers/channel-type-pairs';
import { withPaymentsSwitch } from './helpers/asset-payments-round';
import { requestExit } from './helpers/asset-payments-outbox';
import { withAssetForwards, withAssetOpens } from './helpers/auxiliary-nodes';
import { FeatureFlags } from '../../src/lightning/features/flags';
import { QUOTE } from './helpers/asset-payments-forward';
import {
	endsText,
	hex8,
	reasonsSince
} from './helpers/asset-payments-forward-across';
import { mixedWorld, type IMixedWorld } from './helpers/asset-payments-mixed';
import {
	QUIET,
	SpliceReads,
	TAKES_NONE,
	TCF,
	expectPaid,
	expectWaits,
	heldOn,
	mark,
	payThrough,
	recheckWorld,
	spliceForwardWorld,
	type IRecheckWorld
} from './helpers/asset-payments-recheck';

/** The payments pair's optional bit. */
const PAYMENTS_BIT = 465;

type Undo = () => void;
/** Replace `target[name]`; the returned call puts it back. */
function replace(target: object, name: string, value: unknown): Undo {
	const own = target as Record<string, unknown>;
	const has = Object.prototype.hasOwnProperty.call(own, name);
	const before = own[name];
	own[name] = value;
	return (): void => {
		if (has) own[name] = before;
		else delete own[name];
	};
}

describe('Routed asset payments: a forward into a channel whose adopted splice is proved again (#2398)', function () {
	this.timeout(90000);
	withAssetOpens();
	const s = scratch('asset-payments-forward-recheck-');
	let r: IRecheckWorld | undefined;
	afterEach(() => {
		r?.w.close();
		r = undefined;
		s.release();
	});

	for (const generation of [5, 6] as const)
		it(`R1 (${generation}). during the 60 second recheck, a payment naming B's alias is taken: its add waits, nothing is signed or sent, and it goes once the read answers`, async () => {
			await withPaymentsSwitch(async () => {
				r = await recheckWorld(s, 'r1-' + generation, { generation });
				const { w, reads } = r;
				await r.leaveChecking();
				const from = mark(w);
				const id = payThrough(w);
				await w.settle();
				expectWaits(w, from, id);
				reads.prove(w.B.side);
				await w.settle();
				expectPaid(w, from, [id]);
			});
		});

	it('R2 (6). the same during the check a new block starts', async () => {
		await withPaymentsSwitch(async () => {
			r = await recheckWorld(s, 'r2');
			const { w, reads } = r;
			const tip = w.tip();
			reads.hold(w.B.side);
			await r.block();
			expect(w.tip()).to.equal(tip + 1);
			expect(reads.waiting(w.B.side), "the block's check waits").to.equal(1);
			const from = mark(w);
			const id = payThrough(w);
			await w.settle();
			expectWaits(w, from, id);
			reads.prove(w.B.side);
			await w.settle();
			expectPaid(w, from, [id]);
		});
	});

	it('R3 (6). the same by a quote: the host is asked once, and its terms are placed', async () => {
		await withPaymentsSwitch(async () => {
			r = await recheckWorld(s, 'r3');
			const { w, reads } = r;
			await r.leaveChecking();
			const from = mark(w);
			const id = payThrough(w, { scid: QUOTE });
			await w.settle();
			expectWaits(w, from, id);
			reads.prove(w.B.side);
			await w.settle();
			expectPaid(w, from, [id]);
		});
	});

	it('G1 (6) (guard, green at base; control: R1). during a check, each of these still refuses the forward at once with 4103 and the same text, the host unasked', async () => {
		await withPaymentsSwitch(async () => {
			r = await recheckWorld(s, 'g1');
			const { w, reads, splice } = r;
			const B = w.B.side;
			const id = w.p.id;
			const refused = async (what: string): Promise<void> => {
				const from = mark(w);
				const lane = payThrough(w);
				await w.settle();
				expect(w.lane.failed.slice(from.failed), what).to.deep.equal([
					`${lane} origin 0 code ${TCF}`
				]);
				expect(reasonsSince(w, from.logs), what).to.deep.equal([TAKES_NONE]);
				expect(w.asks.length, what + ': unasked').to.equal(from.asks);
				expect(heldOn(w), what + ': nothing kept').to.deep.equal(QUIET);
			};
			const manager = w.B.manager as unknown as {
				config: { finalOpening: { storage: Record<string, unknown> } };
				assetConversion: object;
				assetUpdates: object;
				finalTransport: object;
				finalObservedClose: Map<string, unknown>;
				suspendAssetSpliceFunding(id: string, txid: string): void;
			};
			const store = manager.config.finalOpening.storage;
			const load = (
				store.loadAssetSpliceFundingInfo as (i: string) => {
					active: object;
				}
			).bind(store);
			const info = (change: (x: { active: object }) => object) => (): Undo =>
				replace(store, 'loadAssetSpliceFundingInfo', (i: string): object => ({
					...load(i),
					...change(load(i))
				}));
			await r.leaveChecking();
			const cases: [string, () => Undo][] = [
				[
					'the ready not exchanged',
					(): Undo =>
						replace(store, 'loadFinalPeerChannelReady', (): null => null)
				],
				[
					'a splice to reconcile',
					info((): object => ({ reconciliation: true }))
				],
				['an import owed', info((): object => ({ awaitingImport: true }))],
				[
					'the splice below its depth',
					info((x): object => ({
						active: { ...x.active, minimumDepth: 1_000 }
					}))
				],
				[
					// Then the channel stands on its opening.
					'no splice adopted, and an opening below its depth',
					(): Undo => {
						const undo = [
							info((): object => ({ active: undefined }))(),
							replace(manager.finalTransport, 'hasDepth', (): boolean => false)
						];
						return (): void => undo.forEach((each): void => each());
					}
				],
				[
					'a conversion in progress',
					(): Undo =>
						replace(manager, 'conversionRefusal', (): string => 'converting')
				],
				[
					'a conversion holding the channel',
					(): Undo =>
						replace(manager.assetConversion, 'held', (): boolean => true)
				],
				[
					'a cooperative close',
					(): Undo =>
						replace(manager.assetUpdates, 'shutting', (): boolean => true)
				],
				[
					'a close seen on the chain',
					(): Undo => {
						manager.finalObservedClose.set(id, { height: 0 });
						return (): void => {
							manager.finalObservedClose.delete(id);
						};
					}
				]
			];
			for (const [what, change] of cases) {
				const undo = change();
				try {
					await refused(what);
				} finally {
					undo();
				}
			}
			expect(reads.waiting(B), 'the same check ran for all').to.equal(1);

			// The peer away; its return proves the splice again.
			w.cut();
			await refused('the peer away');
			await w.reconnect();
			expect(reads.waiting(B)).to.be.above(1);

			// A failed check, then one that never got past its suspended watch.
			reads.refuse(B);
			await w.settle();
			await refused('a failed check');
			reads.prove(B);
			await r.recheck();
			await r.leaveChecking();
			manager.suspendAssetSpliceFunding(id, splice.getId());
			await refused('a suspended check');

			// A header at the height of the last one: the block may be another.
			reads.prove(B);
			await r.recheck();
			reads.hold(B);
			(
				r.book.chains.get(String(B)) as unknown as {
					announce(scripts: string[], block: boolean): void;
				}
			).announce([], true);
			await w.settle();
			expect(reads.waiting(B)).to.equal(1);
			await refused('a replaced tip');

			// Without the payments pair, on a connection that proves it again.
			reads.prove(B);
			await r.recheck();
			w.cut();
			const full = w.p.inits[w.C.side];
			const lacking = FeatureFlags.fromBuffer(full.toBuffer());
			lacking.clearBit(PAYMENTS_BIT);
			w.p.inits[w.C.side] = lacking;
			reads.hold(B);
			await w.reconnect();
			expect(reads.waiting(B)).to.be.above(0);
			await refused('no payments pair');

			// The pair back, and the channel's exit requested.
			w.cut();
			w.p.inits[w.C.side] = full;
			await w.reconnect();
			requestExit(w.B.store, id);
			await refused('an exit requested');
		});
	});

	it('G2 (6) (guard, green at base; control: R1). a splice mined and not yet locked: a forward is refused at once while its check runs, and the channel takes one again once the check proves it', async () => {
		await withPaymentsSwitch(async () => {
			r = await recheckWorld(s, 'g2', {}, { lock: false });
			const { w, reads } = r;
			const now = (): unknown =>
				w.B.manager.assetPaymentsReceiving(w.p.channelId)?.now;
			expect(now(), 'before the check').to.equal(true);
			await r.leaveChecking();
			const from = mark(w);
			const id = payThrough(w);
			await w.settle();
			expect(w.lane.failed).to.deep.equal([`${id} origin 0 code ${TCF}`]);
			expect(reasonsSince(w, from.logs)).to.deep.equal([TAKES_NONE]);
			reads.prove(w.B.side);
			await w.settle();
			expect(now(), 'proved').to.equal(true);
		});
	});
});

describe("Routed asset payments: an asset payment through B while the profile channel's splice is proved again (#2398)", function () {
	this.timeout(120000);
	withAssetOpens();
	withAssetForwards();
	const s = scratch('asset-payments-forward-recheck-mixed-');
	let m: IMixedWorld | undefined;
	afterEach(() => {
		m?.close();
		m = undefined;
		s.release();
	});
	const spliced = async (label: string): Promise<IRecheckWorld> => {
		m = await mixedWorld(s, { generation: 6 });
		const { w, book } = m;
		const reads = new SpliceReads();
		for (const side of [w.B, w.C]) reads.install(side.node, side.side);
		return spliceForwardWorld(
			w,
			book,
			reads,
			(w as unknown as { jump(height: number): Promise<void> }).jump,
			label
		);
	};

	it('R4 (6). E, then B, then C during the recheck: taken, and E paid through once the read answers', async () => {
		await withPaymentsSwitch(async () => {
			const r = await spliced('r4');
			const { w, reads } = r;
			await r.leaveChecking();
			const from = mark(w);
			const sent = m!.eSend();
			await m!.settle();
			expect(sent.threw).to.equal(undefined);
			expect(reasonsSince(w, from.logs)).to.deep.equal([]);
			expect(m!.ePayment(sent.hash), "E's payment waits").to.equal('PENDING');
			expect(w.asks.length - from.asks, 'asked once').to.equal(1);
			expect(heldOn(w)).to.deep.equal({
				htlcs: 1,
				outbox: 1,
				roundInProgress: false
			});
			expect(w.p.link.sent.length, 'nothing sent to C').to.equal(from.sent);
			reads.prove(w.B.side);
			await m!.settle();
			expect(m!.ePayment(sent.hash)).to.equal('COMPLETED');
			expect(endsText(w, from.ends).sort()).to.deep.equal([
				`incoming fulfilled ${hex8(m!.overlayId)}`,
				`outgoing fulfilled ${hex8(w.p.channelId)}`
			]);
			expect(heldOn(w)).to.deep.equal(QUIET);
		});
	});

	it("R5 (6) (guard, green at base; control: R4). C, then B, then E, the check of C's own channel starting while B's host is asked: the forward is placed, and B's fulfil to C waits for the read", async () => {
		await withPaymentsSwitch(async () => {
			const r = await spliced('r5');
			const { w, reads } = r;
			const terms = w.answer.terms;
			w.answer.terms = (request): unknown => {
				w.answer.terms = terms;
				reads.hold(w.B.side);
				(
					w.B.node as unknown as {
						chainWatcher: { recheckAllWatches(): void };
					}
				).chainWatcher.recheckAllWatches();
				return terms(request);
			};
			const from = mark(w);
			const sent = m!.cToE();
			expect(sent.ok).to.equal(true);
			await m!.settle();
			expect(reads.waiting(w.B.side), 'the check runs').to.equal(1);
			expect(reasonsSince(w, from.logs)).to.deep.equal([]);
			expect(m!.ePayment(sent.hash), 'E is paid').to.equal('COMPLETED');
			expect(w.cFulfilled, 'C not yet').to.deep.equal([]);
			expect(heldOn(w), "B's fulfil waits").to.deep.equal({
				htlcs: 0,
				outbox: 1,
				roundInProgress: false
			});
			reads.prove(w.B.side);
			await m!.settle();
			expect(w.cFulfilled.map((x) => x.split(' ')[0])).to.deep.equal([
				String(sent.id)
			]);
			expect(w.cFailed).to.deep.equal([]);
			expect(heldOn(w)).to.deep.equal(QUIET);
		});
	});
});
