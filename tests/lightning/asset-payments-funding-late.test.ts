/**
 * #2187 Step 7, 7c (contract sections 1 and 9 with v1.1): a restarted
 * channel of the private splice profile whose first reestablish runs
 * before its live funding is verified (the regtest's order:
 * `profileNodePair`'s `fundingLate`) moves at that verification, not at
 * the next block. No case mines a block unless it says so. L7 to L11 are
 * in asset-payments-funding-late-2.test.ts.
 *
 * - L1 (5, 6): an add in B's outbox at a crash: nothing at the reconnect;
 *   at the funding the round, C paid once, F fulfilled.
 * - L2 (5, 6): the receiver restarted: no channel:restore-ready at the
 *   reconnect; one at the funding, and a new payment is asked once.
 * - L3: R5's set part: asked again at the funding, then completed.
 * - L4 (guard of C's limit, green at base): F delivered again before the
 *   funding is refused (P5), 4103; after the funding a new add goes.
 * - L6: the funding verified while away: one emission at the next
 *   reestablish (the manager's other triggers held), and the outbox add
 *   goes.
 * - G1 (guard, green at base; control L2): funding before the reconnect:
 *   one emission at the reconnect (the other triggers held), none at a
 *   later funding report or block.
 *
 * Texts are literals. Mutants are listed in the worker's mutants log.
 */
import { expect } from 'chai';
import { scratch } from './helpers/channel-type-pairs';
import { withPaymentsSwitch } from './helpers/asset-payments-round';
import { pendingOf } from './helpers/asset-payments-outbox';
import {
	internals,
	payInvoice,
	profileNodePair
} from './helpers/asset-payments-node';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import {
	QUOTE,
	profileForwardWorld,
	stopB,
	type IProfileForwardWorld
} from './helpers/asset-payments-forward';
import {
	awaitingOf,
	forwardState,
	hex8,
	holdOtherTriggers,
	outboxAtCrash,
	readyCounter
} from './helpers/asset-payments-funding-late';
import type { LightningNode } from '../../src/lightning/node/lightning-node';
import type { IPaymentInfo } from '../../src/lightning/node/types';

const P5 =
	'the outgoing channel of the private splice profile takes no new HTLC now';
const TCF = 0x1000 | 7;

const paymentOf = (
	node: LightningNode,
	hash: Buffer
): IPaymentInfo | undefined =>
	internals(node).payments.get(hash.toString('hex'));
const declinedSince = (w: IProfileForwardWorld, from: number): string[] =>
	w.logs
		.slice(from)
		.filter((l) => l.action === 'asset_forward_declined')
		.map((l) => String(l.data.reason));

describe('Routed asset payments: a restarted channel of the private splice profile moves at its funding verification (#2187 Step 7, 7c, L1 to L6 and G1)', function () {
	this.timeout(60000);
	withAssetOpens();
	const s = scratch('asset-payments-funding-late-');
	afterEach(() => s.release());

	for (const generation of [5, 6] as const)
		it(`L1 (${generation}). an add in B's outbox at a crash: no round at the reconnect; at the funding the round, C paid once and F fulfilled, under the add's id, with no block`, async () => {
			await withPaymentsSwitch(async () => {
				const w = await profileForwardWorld(s, { generation });
				const { ready, onBuilt } = readyCounter();
				const { hash, id } = await outboxAtCrash(w, onBuilt);
				const tip = w.tip();
				const reconnected = { ready: ready.length, ...forwardState(w, hash) };
				await w.pair.fund(w.B.side);
				await w.settle();
				expect({
					reconnected,
					funded: { ready: ready.length, ...forwardState(w, hash) }
				}).to.deep.equal({
					reconnected: {
						ready: 0,
						session: false,
						outboxed: true,
						pending: [`add ${id}`],
						fulfilled: 1,
						paid: 0
					},
					funded: {
						ready: 1,
						session: true,
						outboxed: false,
						pending: [],
						fulfilled: 2,
						paid: 1
					}
				});
				// The add went under the id the outbox held at the crash.
				expect(
					w.pair.asked[w.C.side].map((c) => String(c.htlcId)).slice(-1)
				).to.deep.equal([String(id)]);
				expect(w.tip()).to.equal(tip);
				w.close();
			});
		});

	for (const generation of [5, 6] as const)
		it(`L2 (${generation}). the receiver restarted: no channel:restore-ready at the reconnect, the channel awaiting its restore; one at the funding, and a new payment is asked once and received, with no block`, async () => {
			await withPaymentsSwitch(async () => {
				const w = await profileNodePair(s, { generation });
				const R = w.receiver.side;
				payInvoice(
					w,
					w.receiver.node.createInvoice({
						amountMsat: 5_000n,
						description: 'l2 0'
					})
				);
				await w.settle();
				await w.settle();
				expect(w.received[R].length, 'the first payment').to.equal(1);
				const { ready, onBuilt } = readyCounter();
				await w.restart(R, { connect: false, fundingLate: true, onBuilt });
				await w.reconnect();
				const reconnected = {
					ready: ready.length,
					awaiting: awaitingOf(w.receiver.node)
				};
				await w.fund(R);
				const funded = {
					ready: ready.length,
					awaiting: awaitingOf(w.receiver.node)
				};
				const asked = w.asked[R].length;
				const inv = w.receiver.node.createInvoice({
					amountMsat: 5_000n,
					description: 'l2 1'
				});
				expect(payInvoice(w, inv).status).to.equal('PENDING');
				await w.settle();
				await w.settle();
				expect({
					reconnected,
					funded,
					asked: w.asked[R].length - asked,
					received: w.received[R].filter((h) => h === hex8(inv.paymentHash))
						.length,
					status: paymentOf(w.sender.node, inv.paymentHash)?.status
				}).to.deep.equal({
					reconnected: { ready: 0, awaiting: [w.p.id] },
					funded: { ready: 1, awaiting: [] },
					asked: 1,
					received: 1,
					status: 'COMPLETED'
				});
				w.close();
			});
		});

	it("L3. R5's set part delivered and acked, then a restart with the funding late: nothing asked at the reconnect; at the funding it is asked again (nothing accepted), and the second part completes the set", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileNodePair(s, {
				generation: 5,
				auxiliary: { sendInParts: true }
			});
			const R = w.receiver.side;
			const inv = w.receiver.node.createInvoice({
				amountMsat: 5_000n,
				description: 'l3'
			});
			expect(
				payInvoice(w, inv, { amountMsat: 2_500n, totalMsat: 5_000n }).status
			).to.equal('PENDING');
			await w.settle();
			expect(w.asked[R].length).to.equal(1);
			await w.restart(R, { connect: false, fundingLate: true });
			await w.reconnect();
			expect(w.asked[R].length, 'nothing at the reconnect').to.equal(1);
			expect(awaitingOf(w.receiver.node)).to.deep.equal([w.p.id]);
			await w.fund(R);
			expect(w.asked[R].length, 'asked again at the funding').to.equal(2);
			expect(
				(w.asked[R][1].acceptedHtlcs as unknown[] | undefined)?.length
			).to.equal(0);
			expect(awaitingOf(w.receiver.node)).to.deep.equal([]);
			expect(
				payInvoice(w, inv, { amountMsat: 2_500n, totalMsat: 5_000n }).status
			).to.equal('PENDING');
			await w.settle();
			await w.settle();
			expect(paymentOf(w.sender.node, inv.paymentHash)?.status).to.equal(
				'COMPLETED'
			);
			expect(w.received[R].length).to.equal(1);
			w.close();
		});
	});

	it("L4 (guard of C's limit). B stopped after the row, before the link; F delivered again after the reconnect, before the funding: P5, F failed 4103 once, nothing admitted; after the funding a new add on F is admitted and fulfilled, with no block", async () => {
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
			await w.crash({ connect: false, fundingLate: true });
			await w.reconnect();
			const from = w.logs.length;
			w.lane.redeliver(0n);
			await w.settle();
			expect(declinedSince(w, from)).to.deep.equal([P5]);
			expect(w.lane.failed).to.deep.equal([`0 origin 0 code ${TCF}`]);
			expect(w.links()).to.deep.equal([]);
			expect(pendingOf(w.B.store, w.p.id)).to.deep.equal([]);
			const tip = w.tip();
			await w.pair.fund(w.B.side);
			const next = w.invoice();
			const id = w.lane.add({
				scid: QUOTE,
				hash: next.paymentHash,
				secret: next.paymentSecret
			});
			await w.settle();
			await w.settle();
			expect(w.lane.fulfilled.map((f) => f.split(' ')[0])).to.deep.equal([
				String(id)
			]);
			expect(w.lane.failed.length).to.equal(1);
			expect(w.tip()).to.equal(tip);
			w.close();
		});
	});

	it("L6. the funding verified while the peer is away: no emission then; one channel:restore-ready at the next reestablish, the manager's other triggers held, and the outbox add goes", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5 });
			const { ready, onBuilt } = readyCounter();
			const { hash } = await outboxAtCrash(w, onBuilt);
			const atReconnect = ready.length;
			w.cut();
			await w.settle();
			await w.pair.fund(w.B.side);
			const away = { ready: ready.length, ...forwardState(w, hash) };
			// The reestablish alone can emit.
			const lift = holdOtherTriggers(w.B.manager);
			await w.reconnect();
			await w.settle();
			lift();
			expect({
				atReconnect,
				away,
				back: { ready: ready.length, ...forwardState(w, hash) }
			}).to.deep.equal({
				atReconnect: 0,
				away: {
					ready: 0,
					session: false,
					outboxed: true,
					pending: away.pending,
					fulfilled: 1,
					paid: 0
				},
				back: {
					ready: 1,
					session: true,
					outboxed: false,
					pending: [],
					fulfilled: 2,
					paid: 1
				}
			});
			expect(away.pending).to.have.length(1);
			w.close();
		});
	});

	it("G1 (guard, control L2). the funding verified before the reconnect: one channel:restore-ready at the reconnect (the manager's other triggers held), none at a later funding report or block", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileNodePair(s, { generation: 5 });
			const R = w.receiver.side;
			const { ready, onBuilt } = readyCounter();
			await w.restart(R, { connect: false, onBuilt });
			expect(ready.length, 'at start').to.equal(0);
			// The reestablish alone can emit.
			const lift = holdOtherTriggers(w.receiver.manager);
			await w.reconnect();
			lift();
			expect(ready.length, 'at the reconnect').to.equal(1);
			expect(awaitingOf(w.receiver.node)).to.deep.equal([]);
			await w.fund(R);
			expect(ready.length, 'at a later funding report').to.equal(1);
			await w.block();
			expect(ready.length, 'at a block').to.equal(1);
			const inv = w.receiver.node.createInvoice({
				amountMsat: 5_000n,
				description: 'g1'
			});
			payInvoice(w, inv);
			await w.settle();
			await w.settle();
			expect(paymentOf(w.sender.node, inv.paymentHash)?.status).to.equal(
				'COMPLETED'
			);
			w.close();
		});
	});
});
