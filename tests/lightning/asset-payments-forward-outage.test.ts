/**
 * Issue #2404: after a long outage of its chain server a node takes one
 * header far ahead of the last. A forward's outgoing add that waits in the
 * outbox, in no round yet, is closed as never offered by the pass that
 * header queues; the node's own scans run before it, and closed the
 * incoming channel for a payment that was never passed on.
 *
 * By the channel the payment came in on (helpers/asset-payments-outage.ts):
 * an asset channel of the overlay (judged 18 blocks before the incoming
 * expiry, and again at 6), a bitcoin channel (12 and 6), and a channel of
 * the profile, which goes to the chain by its own arm (18).
 */
import { expect } from 'chai';
import { ChannelState } from '../../src/lightning/channel/types';
import { scratch } from './helpers/channel-type-pairs';
import { preimageOf, withPaymentsSwitch } from './helpers/asset-payments-round';
import { withAssetForwards, withAssetOpens } from './helpers/auxiliary-nodes';
import type { IWireMessage } from './helpers/conversion-managers';
import { hex8 } from './helpers/asset-payments-forward-across';
import { mixedWorld, type IMixedWorld } from './helpers/asset-payments-mixed';
import { closesOf, pendingOf } from './helpers/asset-payments-outbox';
import {
	QUIET,
	SpliceReads,
	heldOn,
	payThrough,
	spliceForwardWorld
} from './helpers/asset-payments-recheck';
import {
	INCOMING,
	MARGIN,
	PASS,
	endsOf,
	expectNeverOffered,
	forwardCloses,
	hearEach,
	neverOffered,
	openRound,
	outageWorld,
	refuseCloses,
	roundRecords,
	roundsWith,
	stopAnswers,
	type IOutageWorld,
	type Incoming
} from './helpers/asset-payments-outage';

const KINDS: Incoming[] = ['asset', 'bitcoin', 'profile'];

describe('A forward whose add was never offered, and one header after an outage (#2404)', function () {
	this.timeout(120000);
	withAssetOpens();
	withAssetForwards();

	const s = scratch('asset-payments-forward-outage-');
	let o: IOutageWorld | undefined;
	let mixed: IMixedWorld | undefined;
	afterEach(() => {
		o?.close();
		o = undefined;
		mixed?.close();
		mixed = undefined;
		s.release();
	});

	/** The payer's HTLC waits at B, whose add `id` is in no round: its incoming expiry. */
	const waits = async (kind: Incoming): Promise<number> => {
		o = await outageWorld(s, kind);
		await openRound(o);
		const expiry = await o.pay();
		expect(expiry - o.w.tip()).to.equal(INCOMING);
		expectNeverOffered(o, 1n);
		return expiry;
	};
	/** The incoming channel lives, and holds nothing of the payment any more. */
	const expectLives = (): void => {
		expect(forwardCloses(o!), 'no close for the forward').to.deep.equal([]);
		expect(o!.closed(), 'the incoming channel').to.equal(false);
		if (o!.kind === 'profile')
			expect(heldOn(o!.w), 'the incoming channel').to.deep.equal(QUIET);
		else {
			const state = o!.w.B.manager.getChannel(o!.incoming)!.getFullState();
			expect(state.state).to.equal(ChannelState.NORMAL);
			expect(state.htlcs.size, 'HTLCs on the incoming channel').to.equal(0);
		}
	};
	/** The pass closed the add, and the payer has its HTLC back. */
	const expectFailedBack = (closes = ['expiry 0,1']): void => {
		expectLives();
		expect(neverOffered(o!)).to.deep.equal(closes);
		expect(roundsWith(o!, 1n), 'still in no round').to.equal(0);
		expect(o!.payer()).to.equal('failed');
		expect(o!.w.links(), 'no link left').to.deep.equal([]);
		expect(o!.w.rows(), 'no row left').to.deep.equal([]);
	};

	for (const kind of KINDS) {
		const most = INCOMING - MARGIN[kind];
		const fewest = PASS + 1 - MARGIN[kind];

		it(`O1 (${kind}). ${most} blocks missed, one header: failed back, the incoming channel lives`, async () => {
			await withPaymentsSwitch(async () => {
				const expiry = await waits(kind);
				await o!.hear(expiry - MARGIN[kind]);
				expectFailedBack();
				// F's add ended in the same pass; both legs told once.
				expect(endsOf(o!)).to.deep.equal(
					[
						`incoming failed ${hex8(o!.incoming)}`,
						`outgoing never-offered ${hex8(o!.out.channelId)}`,
						`outgoing never-offered ${hex8(o!.out.channelId)}`
					].sort()
				);
			});
		});

		it(`O1 (${kind}). ${fewest} blocks missed, the fewest that skip the pass`, async () => {
			await withPaymentsSwitch(async () => {
				const expiry = await waits(kind);
				// One block before the pass would close the add.
				await o!.hear(expiry - PASS - 1);
				expectNeverOffered(o!, 1n);
				await o!.hear(expiry - MARGIN[kind]);
				expectFailedBack();
			});
		});

		it(`O1 (${kind}). a restart in between: the outage's header is the new process's first`, async () => {
			await withPaymentsSwitch(async () => {
				const expiry = await waits(kind);
				await o!.crash({ height: expiry - MARGIN[kind] });
				await o!.settle();
				expectFailedBack();
			});
		});
	}

	for (const [kind, left] of [
		['asset', 6],
		['asset', 1],
		['asset', -3],
		['bitcoin', 6],
		['bitcoin', 1],
		['profile', 1]
	] as const)
		it(`O1 (${kind}). the header comes ${left} before the incoming expiry`, async () => {
			await withPaymentsSwitch(async () => {
				const expiry = await waits(kind);
				await o!.hear(expiry - left);
				expectFailedBack();
			});
		});

	for (const missed of [47, 166])
		it(`O1. ${missed} blocks missed, one header at a time: the pass runs 46 blocks before the scans look`, async () => {
			await withPaymentsSwitch(async () => {
				const expiry = await waits('asset');
				if (missed < INCOMING - MARGIN.asset)
					await o!.hear(expiry - MARGIN.asset - missed);
				await hearEach(o!, expiry - MARGIN.asset, (h): void => {
					// F's add stays in B's round until that round can only fail.
					expect(neverOffered(o!)[0], `at ${expiry - h} left`).to.equal(
						expiry - h > PASS ? undefined : 'expiry 1'
					);
				});
				expectFailedBack(['expiry 1', 'expiry 0']);
			});
		});

	for (const kind of ['asset', 'profile'] as const)
		it(`O1 (${kind}). the payee is away since the add was taken`, async () => {
			await withPaymentsSwitch(async () => {
				const expiry = await waits(kind);
				o!.away('payee');
				await o!.hear(expiry - MARGIN[kind]);
				expectFailedBack();
			});
		});

	for (const kind of ['asset', 'profile'] as const)
		it(`O1 (${kind}). the payer is away: no close, and it is failed once back`, async () => {
			await withPaymentsSwitch(async () => {
				const expiry = await waits(kind);
				o!.away('payer');
				await o!.hear(expiry - MARGIN[kind]);
				expect(neverOffered(o!)).to.deep.equal(['expiry 0,1']);
				expect(o!.closed()).to.equal(false);
				expect(o!.payer()).to.equal('pending');
				// The owed fail waits for the payer over more blocks too.
				await o!.hear(expiry - MARGIN[kind] + 1);
				expect(o!.closed()).to.equal(false);
				await o!.back('payer');
				await o!.settle();
				expectFailedBack();
			});
		});

	for (const kind of ['asset', 'profile'] as const)
		it(`O1 (${kind}). the process that heard the header dies before its pass: the next one's pass comes in time`, async () => {
			await withPaymentsSwitch(async () => {
				const expiry = await waits(kind);
				const store = refuseCloses(o!);
				await o!.hear(expiry - MARGIN[kind]);
				expect(store.refused, 'the pass wrote nothing').to.be.greaterThan(0);
				expect(o!.closed()).to.equal(false);
				store.lift();
				// Its restore judges at the height that process had stored.
				await o!.crash();
				await o!.settle();
				expectFailedBack();
			});
		});

	it('O1. an id that an earlier add took out in a refused round: only the rounds since count', async () => {
		await withPaymentsSwitch(async () => {
			o = await outageWorld(s, 'asset');
			const { w } = o;
			// The payee holds F's payment, far from its expiry.
			const held = w.invoice({ hold: true });
			w.lane.add({
				scid: w.alias(),
				hash: held.paymentHash,
				secret: held.paymentSecret,
				outgoingCltv: w.tip() + 700
			});
			await o.settle();
			expect(roundsWith(o, 0n)).to.equal(1);
			// Its host refuses the round of the next add, 1, which closes.
			const host = w.p.dualFunding[w.C.side] as unknown as {
				checkAssetUpdate: () => void;
			};
			const check = host.checkAssetUpdate;
			host.checkAssetUpdate = (): void => {
				throw new Error('test: refused');
			};
			payThrough(w);
			await o.settle();
			host.checkAssetUpdate = check;
			expect(neverOffered(o)).to.deep.equal(['refused 1']);
			expect(roundsWith(o, 1n)).to.equal(1);
			// The payee settles F's payment: its round stands at B, unfinished.
			let first = true;
			w.p.link.hold((x: IWireMessage): boolean => {
				if (x.from !== w.C.side) return false;
				const pass = first;
				first = false;
				return !pass;
			});
			w.C.node.settleHeldHtlc(held.paymentHash);
			await o.settle();
			// E's add takes 1 again, and waits behind it.
			const expiry = await o.pay();
			expect(w.links()).to.include(`offered-1 <- ${hex8(o.incoming)}:0`);
			expect(roundsWith(o, 1n), 'the earlier one only').to.equal(1);
			await o.hear(expiry - MARGIN.asset);
			expect(neverOffered(o)).to.deep.equal(['refused 1', 'expiry 1']);
			expectLives();
			expect(o.payer()).to.equal('failed');
		});
	});

	for (const away of [false, true])
		it(`O1. behind a round of B that carries no add and can no longer be staged, the payee ${
			away ? 'away' : 'silent'
		}: the same pass closes the add`, async () => {
			await withPaymentsSwitch(async () => {
				o = await outageWorld(s, 'asset');
				const { w } = o;
				const after = w.tip() + INCOMING - MARGIN.asset;
				// The payee holds F's payment, with 10 blocks left by then.
				const held = w.invoice({ hold: true });
				w.lane.add({
					scid: w.alias(),
					hash: held.paymentHash,
					secret: held.paymentSecret,
					outgoingCltv: after + 10
				});
				await o.settle();
				// B fails a payment of the payee, and that round is not answered.
				const own = (): number =>
					roundRecords(o!).filter((r): boolean => r.origin).length;
				expect(own()).to.equal(1);
				w.p.link.hold(
					(x: IWireMessage): boolean => x.from === w.C.side && own() > 1
				);
				expect(
					w.cAdd({ scid: Buffer.alloc(8, 9), preimage: preimageOf(0x5d) }).ok
				).to.equal(true);
				await o.settle();
				expect(own()).to.equal(2);
				const expiry = await o.pay();
				expect(pendingOf(w.B.store, o.out.id)).to.deep.equal([
					'fail 0',
					'add 1'
				]);
				expectNeverOffered(o, 1n);
				if (away) o.away('payee');
				await o.hear(after);
				expect(after).to.equal(expiry - MARGIN.asset);
				expect(neverOffered(o)).to.deep.equal(['expiry 1']);
				expectLives();
				expect(o.payer()).to.equal('failed');
			});
		});

	for (const since of [false, true])
		it(`O1. a round of the payee stands with an add of its own under the same id, recorded ${
			since ? 'after' : 'before'
		} the payer's: it is no round of B`, async () => {
			await withPaymentsSwitch(async () => {
				o = await outageWorld(s, 'asset');
				const { w } = o;
				/** The payee pays nobody B knows: the id its add takes. */
				const payeePays = async (n: number): Promise<bigint> => {
					const { ok, id } = w.cAdd({
						scid: Buffer.alloc(8, 9),
						preimage: preimageOf(n)
					});
					expect(ok).to.equal(true);
					await o!.settle();
					return id;
				};
				const payeeRound = async (): Promise<void> => {
					// Its layout goes through, and nothing after it.
					stopAnswers(o!, 1);
					expect(await payeePays(0x5e)).to.equal(1n);
					expect(roundRecords(o!).at(-1)!.origin).to.equal(false);
				};
				// Both sides' next add is 1.
				expect(await payeePays(0x5d)).to.equal(0n);
				const held = w.invoice({ hold: true });
				w.lane.add({
					scid: w.alias(),
					hash: held.paymentHash,
					secret: held.paymentSecret,
					outgoingCltv: w.tip() + 700
				});
				await o.settle();
				if (since) {
					// A conversion holds B's adds back between admission and round.
					const store = w.B.store as unknown as Record<
						string,
						(...a: unknown[]) => unknown
					>;
					const append = store.appendAssetSpliceEvent.bind(w.B.store);
					store.appendAssetSpliceEvent = (...a): unknown => {
						if ((a[2] as { kind?: string }).kind === 'asset-update-outbox')
							(
								w.B.manager as unknown as {
									assetUpdates: { held: () => boolean };
								}
							).assetUpdates.held = (): boolean => true;
						return append(...a);
					};
				} else await payeeRound();
				const expiry = await o.pay();
				expect(w.links()).to.include(`offered-1 <- ${hex8(o.incoming)}:0`);
				if (since) await payeeRound();
				expectNeverOffered(o, 1n);
				await o.hear(expiry - MARGIN.asset);
				expect(neverOffered(o)).to.deep.equal(['expiry 1']);
				expectLives();
				expect(o.payer()).to.equal('failed');
			});
		});

	it("O1. behind a check of the channel's splice that does not end, as it was found", async () => {
		await withPaymentsSwitch(async () => {
			mixed = await mixedWorld(s, { generation: 6 });
			const { w, book } = mixed;
			const reads = new SpliceReads();
			for (const side of [w.B, w.C]) reads.install(side.node, side.side);
			const r = await spliceForwardWorld(
				w,
				book,
				reads,
				(w as unknown as { jump(height: number): Promise<void> }).jump,
				'outage'
			);
			await r.leaveChecking();
			const sent = w.p.link.sent.length;
			const paid = mixed.eSend();
			await mixed.settle();
			expect(w.p.link.sent.length, 'nothing sent').to.equal(sent);
			await book.advanceTo(w.tip() + INCOMING - 10);
			await mixed.settle();
			expect(closesOf(w.B.store, w.p.id).map((c) => c.cause)).to.deep.equal([
				'expiry'
			]);
			expect(
				w.B.manager.getChannel(mixed.overlayId)!.getFullState().state
			).to.equal(ChannelState.NORMAL);
			expect(mixed.ePayment(paid.hash)).to.equal('FAILED');
			expect(mixed.overlayHtlcs()).to.deep.equal([]);
		});
	});
});
