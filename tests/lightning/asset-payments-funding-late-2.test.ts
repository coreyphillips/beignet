/**
 * #2187 Step 7, 7c (contract sections 1 and 9 with v1.1), continued from
 * asset-payments-funding-late.test.ts: what verifies, what is contained,
 * and what else waits for the funding.
 *
 * - L7: the funding read throws: contained and reported, no emission, the
 *   channel kept waiting; the next block emits once.
 * - L8: the chain's report alone (b), the block alone (c) and the
 *   coordinator alone (d: the lock retry, the peer's splice_locked) each
 *   emit and pump.
 * - L9 (green at base): the depth's callback throwing leaves the depth set
 *   and refuses nothing.
 * - L10 (5, 6): a round in progress at a crash completes at the funding
 *   (v1.1 MUST-1).
 * - L11: fundingVerified runs one replacement step for a replacing
 *   channel, none for another, and none once the connection it was queued
 *   under is gone (v1.1 MUST-1).
 *
 * Texts are literals. Mutants are listed in the worker's mutants log.
 */
import { expect } from 'chai';
import { scratch } from './helpers/channel-type-pairs';
import { withPaymentsSwitch } from './helpers/asset-payments-round';
import {
	payInvoice,
	profileNodePair,
	type IProfileNodePair
} from './helpers/asset-payments-node';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import { profileForwardWorld } from './helpers/asset-payments-forward';
import {
	forwardState,
	hex8,
	outboxAtCrash,
	readyCounter,
	transportOf,
	waitingOf,
	type ISessionView
} from './helpers/asset-payments-funding-late';

describe('Routed asset payments: a restarted channel of the private splice profile moves at its funding verification (#2187 Step 7, 7c, L7 to L11)', function () {
	this.timeout(60000);
	withAssetOpens();
	const s = scratch('asset-payments-funding-late-2-');
	afterEach(() => s.release());

	it("L7. the funding verification's height read throws while armed: no uncaught exception, the error reported, no emission and the channel kept waiting; disarmed, the next block emits once and the round goes", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5 });
			const { ready, onBuilt } = readyCounter();
			const { hash } = await outboxAtCrash(w, onBuilt);
			const errors: string[] = [];
			w.B.manager.on('error', (_id: unknown, message: string): void => {
				errors.push(message);
			});
			const uncaught: unknown[] = [];
			const onUncaught = (e: unknown): void => {
				uncaught.push(e);
			};
			process.on('uncaughtException', onUncaught);
			// Armed: the verification's own height read throws.
			const m = w.B.manager as unknown as Record<string, unknown>;
			const height = (m.assetUpdateHeight as (id: string) => unknown).bind(m);
			const armed = { value: true };
			m.assetUpdateHeight = (id: string): unknown => {
				if (
					armed.value &&
					String(new Error().stack).includes('assetPaymentsFundingVerified')
				)
					throw new Error('height read down');
				return height(id);
			};
			try {
				await w.pair.fund(w.B.side);
				await w.settle();
				expect({
					ready: ready.length,
					waiting: waitingOf(w.B.manager, w.p.id),
					reported: errors.includes('height read down'),
					...forwardState(w, hash)
				}).to.deep.equal({
					ready: 0,
					waiting: true,
					reported: true,
					session: false,
					outboxed: true,
					pending: forwardState(w, hash).pending,
					fulfilled: 1,
					paid: 0
				});
				armed.value = false;
				await w.block();
				await w.settle();
				expect({ ready: ready.length, ...forwardState(w, hash) }).to.deep.equal(
					{
						ready: 1,
						session: true,
						outboxed: false,
						pending: [],
						fulfilled: 2,
						paid: 1
					}
				);
				await w.block();
				expect(ready.length).to.equal(1);
				expect(uncaught).to.deep.equal([]);
			} finally {
				process.removeListener('uncaughtException', onUncaught);
				delete m.assetUpdateHeight;
			}
			w.close();
		});
	});

	for (const trigger of [
		'(b) the chain report',
		'(c) the block',
		'(d) the lock retry',
		"(d) the peer's splice_locked"
	] as const)
		it(`L8 ${trigger}. the funding's height held unverified for every read until that trigger's own verification reads it: that trigger alone emits once and pumps`, async () => {
			await withPaymentsSwitch(async () => {
				const w = await profileForwardWorld(s, { generation: 5 });
				const { ready, onBuilt } = readyCounter();
				const { hash } = await outboxAtCrash(w, onBuilt);
				const m = w.B.manager as unknown as Record<string, unknown>;
				const height = (m.assetUpdateHeight as (id: string) => unknown).bind(m);
				// Held for every read; armed, released by the first verification
				// read under `frame`, and free from then.
				const hold = { phase: 'held', frame: '' };
				m.assetUpdateHeight = (id: string): unknown => {
					if (hold.phase === 'armed') {
						const stack = String(new Error().stack);
						if (
							stack.includes('assetPaymentsFundingVerified') &&
							stack.includes(hold.frame)
						)
							hold.phase = 'free';
					}
					return hold.phase === 'free' ? height(id) : undefined;
				};
				const confirmation = (
					w.B.manager as unknown as {
						assetSpliceConfirmation: Record<string, unknown>;
					}
				).assetSpliceConfirmation;
				try {
					await w.pair.fund(w.B.side);
					await w.settle();
					const before = { ready: ready.length, ...forwardState(w, hash) };
					const tip = w.tip();
					hold.phase = 'armed';
					if (trigger === '(b) the chain report') {
						hold.frame = 'ChannelManager.observeFinalFunding';
						w.B.manager.observeFinalFunding(
							w.p.id,
							w.p.fundingTxid,
							tip - 10,
							false
						);
					} else if (trigger === '(c) the block') {
						hold.frame = 'ChannelManager.handleNewBlock';
						await w.block();
					} else if (trigger === '(d) the lock retry') {
						hold.frame = 'ChannelManager.retryAssetSpliceLocks';
						confirmation.retry = async (): Promise<void> => undefined;
						await w.B.manager.retryAssetSpliceLocks(w.p.id);
					} else {
						hold.frame = 'ChannelManager.receiveAssetSpliceLocked';
						confirmation.receive = async (): Promise<boolean> => false;
						expect(
							await w.B.manager.receiveAssetSpliceLocked(
								w.p.nodeIds[w.C.side],
								Buffer.alloc(0)
							)
						).to.equal(false);
					}
					await w.settle();
					await w.settle();
					expect({
						before,
						phase: hold.phase,
						after: { ready: ready.length, ...forwardState(w, hash) }
					}).to.deep.equal({
						before: {
							ready: 0,
							session: false,
							outboxed: true,
							pending: before.pending,
							fulfilled: 1,
							paid: 0
						},
						phase: 'free',
						after: {
							ready: 1,
							session: true,
							outboxed: false,
							pending: [],
							fulfilled: 2,
							paid: 1
						}
					});
					if (trigger !== '(c) the block') expect(w.tip()).to.equal(tip);
				} finally {
					delete m.assetUpdateHeight;
					delete confirmation.retry;
					delete confirmation.receive;
				}
				w.close();
			});
		});

	it("L9. the opening depth's callback throwing leaves the depth set and refuses nothing; the channel's next block emits and its round goes", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5 });
			const { ready, onBuilt } = readyCounter();
			const { hash } = await outboxAtCrash(w, onBuilt);
			const errors: string[] = [];
			w.B.manager.on('error', (_id: unknown, message: string): void => {
				errors.push(message);
			});
			const transport = (
				w.B.manager as unknown as { finalTransport: Record<string, unknown> }
			).finalTransport;
			const verified = transport.verified;
			transport.verified = (): void => {
				throw new Error('verified down');
			};
			await w.pair.fund(w.B.side);
			await w.settle();
			expect(
				(transport.hasDepth as (id: string) => boolean).call(transport, w.p.id)
			).to.equal(true);
			expect(errors.filter((e) => e.includes('verified down'))).to.deep.equal(
				[]
			);
			transport.verified = verified;
			await w.block();
			await w.settle();
			expect({ ready: ready.length, ...forwardState(w, hash) }).to.deep.equal({
				ready: 1,
				session: true,
				outboxed: false,
				pending: [],
				fulfilled: 2,
				paid: 1
			});
			w.close();
		});
	});

	for (const generation of [5, 6] as const)
		it(`L10 (${generation}). a round in progress at a crash of the sender (secured, its revocation never sent): at the reconnect its session waits for the funding; at the funding the round completes and the payment is received, with no block`, async () => {
			await withPaymentsSwitch(async () => {
				const w: IProfileNodePair = await profileNodePair(s, { generation });
				const S = w.sender.side;
				const R = w.receiver.side;
				payInvoice(
					w,
					w.receiver.node.createInvoice({
						amountMsat: 5_000n,
						description: 'l10 0'
					})
				);
				await w.settle();
				await w.settle();
				expect(w.received[R].length, 'the first payment').to.equal(1);
				// From the sender's secured append on, the link drops its frames.
				const store = w.sender.store as unknown as Record<string, unknown>;
				const append = (
					store.appendAssetSpliceEvent as (...a: unknown[]) => unknown
				).bind(w.sender.store);
				const dropping = { value: false };
				store.appendAssetSpliceEvent = (...a: unknown[]): unknown => {
					const out = append(...a);
					if (
						(a[2] as { kind?: string } | undefined)?.kind ===
						'asset-update-secured'
					)
						dropping.value = true;
					return out;
				};
				const link = (
					w.p as unknown as {
						link: {
							drop(rule: (m: { from: number }) => boolean): void;
							clearRules(): void;
						};
					}
				).link;
				link.drop(
					(m: { from: number }): boolean => dropping.value && m.from === S
				);
				const inv = w.receiver.node.createInvoice({
					amountMsat: 5_000n,
					description: 'l10 1'
				});
				payInvoice(w, inv);
				await w.settle();
				delete store.appendAssetSpliceEvent;
				link.clearRules();
				expect(dropping.value, 'secured').to.equal(true);
				await w.crash(S, { connect: false, fundingLate: true });
				await w.reconnect();
				await w.settle();
				const session = (): ISessionView | undefined =>
					transportOf(w.sender.manager).sessions.get(w.p.id);
				const head = (): Record<string, unknown> =>
					w.sender.store.assetSpliceUpdateHead(w.p.id) as unknown as Record<
						string,
						unknown
					>;
				const inProgress = (): string | null => {
					const p = head().inProgress as { stateNumber: bigint } | undefined;
					return p ? String(p.stateNumber) : null;
				};
				const reconnected = {
					waitingForFunding: !!session()?.waitingForFunding,
					inProgress: inProgress() !== null,
					received: w.received[R].length
				};
				const tip = w.tip();
				await w.fund(S);
				await w.settle();
				expect({
					reconnected,
					funded: {
						completed: !!session()?.completed,
						inProgress: inProgress(),
						received: w.received[R].filter((h) => h === hex8(inv.paymentHash))
							.length
					}
				}).to.deep.equal({
					reconnected: {
						waitingForFunding: true,
						inProgress: true,
						received: 1
					},
					funded: { completed: true, inProgress: null, received: 1 }
				});
				expect(w.tip()).to.equal(tip);
				w.close();
			});
		});

	it("L11. fundingVerified for a replacing channel runs one replacement step in the channel's queue with its params; none for a channel not replacing, nor once the connection it was queued under is gone", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileNodePair(s, { generation: 5 });
			const t = transportOf(w.sender.manager);
			const calls: [string, unknown][] = [];
			const own = t as unknown as Record<string, unknown>;
			own.replace = async (id: string, p: unknown): Promise<void> => {
				calls.push([id, p]);
			};
			try {
				expect(typeof t.fundingVerified).to.equal('function');
				t.replacing.add(w.p.id);
				t.fundingVerified!(w.p.id);
				await w.settle();
				expect(calls.length).to.equal(1);
				expect(calls[0][0]).to.equal(w.p.id);
				expect(calls[0][1]).to.deep.equal(t.channel(w.p.id));
				t.replacing.delete(w.p.id);
				t.fundingVerified!(w.p.id);
				await w.settle();
				expect(calls.length).to.equal(1);
				// Queued behind a step that waits, then the link drops: the
				// step reads the connection again and replaces nothing.
				t.replacing.add(w.p.id);
				let open: () => void = (): void => undefined;
				const gate = new Promise<void>((r): void => {
					open = r;
				});
				void (
					own.run as (id: string, a: () => Promise<void>) => Promise<void>
				).call(t, w.p.id, (): Promise<void> => gate);
				t.fundingVerified!(w.p.id);
				w.cut();
				open();
				await w.settle();
				expect(calls.length).to.equal(1);
			} finally {
				delete own.replace;
				t.replacing.delete(w.p.id);
			}
			w.close();
		});
	});
});
