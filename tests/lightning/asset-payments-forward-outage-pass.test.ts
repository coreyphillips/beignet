/**
 * Issue #2404: a forward's add that was never offered is passed over at the
 * first header that finds it due, since the pass that header queues closes
 * it. Here that pass does not come, or does not get through: the incoming
 * channel goes to the chain at the next block, and with blocks one at a
 * time at the same block as before.
 */
import { expect } from 'chai';
import type { Channel } from '../../src/lightning/channel/channel';
import { scratch } from './helpers/channel-type-pairs';
import {
	PHASE,
	fulfil,
	v2Add,
	withPaymentsSwitch
} from './helpers/asset-payments-round';
import { withAssetForwards, withAssetOpens } from './helpers/auxiliary-nodes';
import { payThrough } from './helpers/asset-payments-recheck';
import {
	outboxWorld,
	type IOutboxWorld
} from './helpers/asset-payments-outbox';
import {
	MARGIN,
	PASS,
	expectNeverOffered,
	forwardCloses,
	hearEach,
	neverOffered,
	openRound,
	outageWorld,
	refuseCloses,
	roundsWith,
	stopAnswers,
	type IOutageWorld,
	type Incoming
} from './helpers/asset-payments-outage';

describe('A forward whose add was never offered, and the pass that does not come (#2404)', function () {
	this.timeout(120000);
	withAssetOpens();
	withAssetForwards();

	const s = scratch('asset-payments-forward-outage-pass-');
	let o: IOutageWorld | undefined;
	afterEach(() => {
		o?.close();
		o = undefined;
		s.release();
	});

	/** The payer's HTLC waits at B, whose add `1` is in no round: its incoming expiry. */
	const waits = async (kind: Incoming): Promise<number> => {
		o = await outageWorld(s, kind);
		await openRound(o);
		const expiry = await o.pay();
		expectNeverOffered(o, 1n);
		return expiry;
	};

	for (const [kind, left] of [
		['asset', 18],
		['asset', 6],
		['bitcoin', 12],
		['bitcoin', 6],
		['profile', 18]
	] as const)
		it(`O3 (${kind}). the store refuses the close, ${left} blocks left: closed at the next block`, async () => {
			await withPaymentsSwitch(async () => {
				const expiry = await waits(kind);
				const store = refuseCloses(o!);
				await o!.hear(expiry - left);
				expect(store.refused, 'the pass was tried').to.be.greaterThan(0);
				expectNeverOffered(o!, 1n);
				expect(o!.closed(), 'at the first block').to.equal(false);
				await o!.hear(expiry - left + 1);
				expect(o!.closed(), 'at the next').to.equal(true);
				store.lift();
			});
		});

	it('O3. the tip given again is no new block: only the next one closes', async () => {
		await withPaymentsSwitch(async () => {
			const expiry = await waits('asset');
			const store = refuseCloses(o!);
			await o!.hear(expiry - MARGIN.asset);
			for (let n = 0; n < 3; n++) {
				o!.w.B.node.handleNewBlock(expiry - MARGIN.asset);
				await o!.settle();
				expect(o!.closed(), `given again, ${n}`).to.equal(false);
			}
			await o!.hear(expiry - MARGIN.asset + 1);
			expect(forwardCloses(o!)).to.have.length(1);
			store.lift();
		});
	});

	for (const [kind, left] of [
		['asset', 18],
		['bitcoin', 12],
		['profile', 18]
	] as const)
		it(`O3 (${kind}). blocks one at a time, the store refusing all along: closed with ${left} left, as before`, async () => {
			await withPaymentsSwitch(async () => {
				const expiry = await waits(kind);
				const store = refuseCloses(o!);
				await o!.hear(expiry - PASS - 1);
				await hearEach(o!, expiry - left - 1, (h): void => {
					expect(o!.closed(), `at ${expiry - h} left`).to.equal(false);
				});
				expect(store.refused).to.be.greaterThan(40);
				expect(o!.closed()).to.equal(false);
				await o!.hear(expiry - left);
				expect(o!.closed()).to.equal(true);
				store.lift();
			});
		});

	it('O3. the pass was refused at the block that found the add due, then the outage: closed at its first header', async () => {
		await withPaymentsSwitch(async () => {
			const expiry = await waits('asset');
			const store = refuseCloses(o!);
			await o!.hear(expiry - PASS);
			expect(store.refused, 'the pass was tried').to.be.greaterThan(0);
			expect(o!.closed()).to.equal(false);
			await o!.hear(expiry - MARGIN.asset);
			expect(o!.closed()).to.equal(true);
			store.lift();
		});
	});

	it("O3. B's host does not answer its open round, so the pass waits in the queue: closed at the next block", async () => {
		await withPaymentsSwitch(async () => {
			o = await outageWorld(s, 'asset');
			let asked = 0;
			(
				o.w.p.dualFunding[o.w.B.side] as unknown as {
					signAssetUpdateViews: () => Promise<never>;
				}
			).signAssetUpdateViews = (): Promise<never> => {
				asked++;
				return new Promise((): void => undefined);
			};
			// The payee's ack and its offer: B's own signatures are next.
			stopAnswers(o, 2);
			payThrough(o.w);
			await o.settle();
			expect(asked).to.equal(1);
			const expiry = await o.pay();
			expectNeverOffered(o, 1n);
			await o.hear(expiry - MARGIN.asset);
			expect(neverOffered(o), 'no pass').to.deep.equal([]);
			expect(o.closed()).to.equal(false);
			await o.hear(expiry - MARGIN.asset + 1);
			expect(o.closed()).to.equal(true);
			expect(roundsWith(o, 1n)).to.equal(0);
		});
	});

	for (const kind of ['asset', 'bitcoin', 'profile'] as const)
		it(`O3 (${kind}). the pass closed the add but the incoming channel takes no fail yet: failed at the next block`, async () => {
			await withPaymentsSwitch(async () => {
				const expiry = await waits(kind);
				const { manager } = o!.w.B;
				let refused = 0;
				const fail = manager.failHtlc.bind(manager);
				const channel = manager.getChannel(o!.incoming);
				// A channel of the profile has no gate: it refuses the call.
				if (channel)
					channel.canFailHtlc = (): boolean => {
						refused++;
						return false;
					};
				else
					manager.failHtlc = (id, ...rest): ReturnType<typeof fail> => {
						if (!id.equals(o!.incoming)) return fail(id, ...rest);
						refused++;
						return { ok: false, actions: [], error: 'test: refused' };
					};
				await o!.hear(expiry - MARGIN[kind]);
				if (channel) delete (channel as Partial<Channel>).canFailHtlc;
				else manager.failHtlc = fail;
				expect(refused).to.be.greaterThan(0);
				expect(neverOffered(o!)).to.deep.equal(['expiry 0,1']);
				expect(o!.payer()).to.equal('pending');
				await o!.hear(expiry - MARGIN[kind] + 1);
				expect(o!.closed()).to.equal(false);
				expect(o!.payer()).to.equal('failed');
				expect(o!.w.links()).to.deep.equal([]);
			});
		});

	it("O3. a restart, the store still refusing: the new process's first header passes it over once more, its second closes", async () => {
		await withPaymentsSwitch(async () => {
			const expiry = await waits('asset');
			const store = refuseCloses(o!);
			await o!.hear(expiry - MARGIN.asset);
			const before = store.refused;
			await o!.crash();
			expect(store.refused, 'refused again').to.be.greaterThan(before);
			expect(o!.closed()).to.equal(false);
			await o!.hear(expiry - MARGIN.asset + 1);
			expect(o!.closed()).to.equal(true);
			store.lift();
		});
	});
});

/**
 * This side's round fulfils a payment and is not answered, and its next
 * state keeps an HTLC that comes within 18 blocks: it can never be staged.
 * An add that waits behind it has its own expiry, which the same step reads.
 */
describe('An add behind a stalled round that carries none (#2404)', function () {
	this.timeout(60000);
	let w: IOutboxWorld | undefined;
	afterEach(() => {
		w?.close();
		w = undefined;
	});

	const TIP = 600900;
	for (const [side, who] of [
		[0, 'opener'],
		[1, 'acceptor']
	] as const)
		for (const away of [false, true])
			it(`O3. the ${who}'s, the peer ${
				away ? 'away' : 'silent'
			}: the due add closes in the pass that finds the round stalled`, async () => {
				await withPaymentsSwitch(async () => {
					w = await outboxWorld({
						payments: [true, true],
						heights: [TIP, TIP]
					});
					const peer = 1 - side;
					const add = (
						id: bigint,
						n: number,
						cltvExpiry: number
					): ReturnType<typeof v2Add> =>
						v2Add(id, n, undefined, { amountMsat: 1_000_000n, cltvExpiry });
					// This side settles the peer's 0; the peer's 1 stays.
					expect(w.admit(peer, add(0n, 0, TIP + 400), 0n).ok).to.equal(true);
					await w.drain();
					expect(w.admit(peer, add(1n, 1, TIP + 60), 1n).ok).to.equal(true);
					await w.drain();
					w.dropNext(peer, (m) => m.phase === PHASE.layout_ack);
					expect(w.admit(side, fulfil(0n, 0)).ok).to.equal(true);
					await w.drain();
					const height = w.head(side).nextNumber;
					expect(w.remembered(side, height)!.changes).to.have.length(1);
					// This side's add waits behind it.
					expect(w.admit(side, add(0n, 2, TIP + 60), 0n).ok).to.equal(true);
					await w.drain();
					if (away) w.away[side] = true;
					w.heights[0] = w.heights[1] = TIP + 60 - 18;
					w.block(side);
					await w.drain();
					expect(w.closes(side)).to.deep.equal([
						{ serial: 1, ids: ['0'], cause: 'expiry', height: String(height) }
					]);
					expect(w.deliveries[side]).to.deep.equal([
						{ kind: 'never-offered', htlcId: 0n }
					]);
					expect(w.queued(side)).to.deep.equal(['fulfill 0']);
				});
			});
});
