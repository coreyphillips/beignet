/**
 * A final channel whose stored data is older than its peer's (#2434), one case
 * at a time: what the table of `older-final-channel.test.ts` leaves out. The
 * lines are read the same way.
 */
import { expect } from 'chai';
import sinon from 'sinon';
import { Transaction } from 'bitcoinjs-lib';
import { laterCommitment } from '../../src/lightning/chain/later-commitment';
import {
	AssetSpliceTransport,
	type AssetSpliceHost
} from '../../src/lightning/channel/asset-splice-transport';
import { sha256 } from '../../src/lightning/crypto/provider';
import {
	decodeTxAddInputMessage,
	encodeTxAddInputMessage
} from '../../src/lightning/message/interactive-tx';
import { encodeStfuMessage } from '../../src/lightning/message/stfu';
import { MessageType } from '../../src/lightning/message/types';
import { PaymentStatus } from '../../src/lightning/node/payment-types';
import {
	finalDataLoss,
	finalDataLossKey
} from '../../src/lightning/storage/final-data-loss';
import { run } from './helpers/asset-close-run';
import { scratch, type Scratch } from './helpers/channel-type-pairs';
import { assetClose } from './helpers/closed-asset';
import { PAYMENTS, plainClose, type Watched } from './helpers/closed-channel';
import { conversionInit, conversionPair } from './helpers/conversion-managers';
import {
	frozen,
	idle,
	named,
	preimageOf,
	sent,
	START,
	told,
	type ExitWorld
} from './helpers/final-exit-world';
import {
	meet,
	olderAsset,
	olderPlain,
	olderSwitched,
	PAID,
	pays
} from './helpers/older-data';

const LOSS = 'Peer proved a later commitment; original exit is unsafe';
/** The row of one whose peer has not closed. */
const WAITS =
	'ERRORED older | nothing | 1 balance unknown | unknown unseen pending | ?';
const UNITS = [{ n: 0, sat: 12_000, units: 5n, expiry: 230 }];

const latest = (w: ExitWorld): Transaction =>
	named(w, "the peer's latest commitment");
const closes = (w: ExitWorld): unknown => w.chain.admit(latest(w));
/** Its owner asks for a force close. It is refused, and nothing is sent. */
function expectNoForceClose({ w }: Watched): void {
	w.take();
	expect(w.forceClose()).to.deep.equal({ ok: false, error: LOSS });
	expect(sent(w.take())).to.deep.equal([]);
}

/** A release before this one marked the ledger, and kept no point of the peer's. */
function marks({ id, pair: { stores, sides } }: ExitWorld): void {
	const msg = stores[1].finalUpdateReestablish(id, sides[1].root);
	expect(() =>
		stores[0].acceptFinalUpdateReestablish(id, sides[0].root, msg)
	).to.throw(LOSS);
}

/** A release before this one does not read the mark of an asset channel, and asks for its exit. */
function asksForExit({ store, id }: ExitWorld): void {
	const key = finalDataLossKey(id);
	const mark = store.loadMetadata(key)!;
	store.deleteMetadata(key);
	store.requestFinalOpeningExit(id);
	store.saveMetadata(key, mark);
}

/** A splice that the wallet host was asked to give units to, before the peer went away. */
async function authorisesSplice({ store, id, chain, pair }: ExitWorld) {
	const [{ root }, { binding }] = pair.sides;
	let attempt = '';
	const host: Partial<AssetSpliceHost> = {
		proposeSplice: async (ctx) => {
			attempt = ctx.attempt.toString('hex');
			return Buffer.from('proposal');
		},
		spliceContribution: () => 0n
	};
	const nothing = (): undefined => undefined;
	const splices = new AssetSpliceTransport(
		{ storage: store, root },
		host as AssetSpliceHost,
		() => true,
		() => true,
		() => chain.height,
		nothing,
		async () => 'unspent',
		nothing,
		nothing,
		nothing
	);
	await splices.start(id, { fundingFeeratePerkw: 1000, minimumDepth: 3 });
	splices.handle(
		binding.nodeId,
		MessageType.STFU,
		encodeStfuMessage({ channelId: Buffer.from(id, 'hex'), initiator: false })
	);
	await idle();
	store.appendAssetSpliceEvent(id, store.readAssetSpliceJournal(id), {
		kind: 'splice-authorization-start',
		attempt
	});
	splices.destroy();
}

const HASH = sha256(preimageOf(0));
const payment = ({ started }: ExitWorld): string =>
	started!.node.listPayments().find((p) => p.paymentHash.equals(HASH))!.status;

describe('A final channel with older data, case by case', function () {
	this.timeout(300_000);
	let s: Scratch;
	before((): void => {
		conversionInit();
	});
	beforeEach((): void => {
		s = scratch('older-cases-');
	});
	afterEach((): void => {
		s.release();
	});

	for (const [kind, make] of [
		[
			'a plain one',
			(): Promise<Watched> => olderPlain(s, { ...PAID, act: meet })
		],
		[
			'an asset channel',
			(): Promise<Watched> =>
				olderAsset(s, { payments: UNITS, known: true, act: meet })
		]
	] as const)
		it(`waits for the peer to close it, also past the time limits of its payments: ${kind}`, async () => {
			const x = await make();
			const { w } = x;
			expect(x.line).to.equal(WAITS);
			const { localBalanceSats, remoteBalanceSats, closeStatus } = x.row;
			expect([localBalanceSats, remoteBalanceSats]).to.deep.equal([0, 0]);
			expect(closeStatus!.closingTxid).to.equal(undefined);
			expect(told(w.take())).to.deep.equal([`200 CHANNEL_ERROR: ${LOSS}`]);
			await x.restart();
			w.take();
			await x.mine(60);
			expect(x.take()).to.deep.equal([]);
			expect(w.take()).to.deep.equal([]);
			expectNoForceClose(x);
		});

	it('is not closed by this side once the close of the peer is seen', async () => {
		for (const x of [
			await olderPlain(s, { rounds: [0, 2], act: closes }),
			await olderAsset(s, { act: closes })
		]) {
			expectNoForceClose(x);
			await x.mine(1);
			const { line } = x;
			expectNoForceClose(x);
			expect(x.line).to.equal(line);
		}
	});

	it('waits again once the close of the peer is gone, and claims from the next', async () => {
		const x = await olderPlain(s, { rounds: [1, 1], act: closes });
		await x.mine(2);
		await x.w.reorganise(2, true);
		expect(x.line).to.equal(WAITS);
		await x.restart();
		expectNoForceClose(x);
		closes(x.w);
		await x.mine(8);
		expect(x.line).to.equal(
			'FORCE_CLOSED older | O 87783 | remote 201 sweeping over | balance 88953 claimed 202'
		);
	});

	it('sends nothing when the peer has spliced since, and does not take the splice for a close', async () => {
		const x = await olderPlain(s, {
			rounds: [1, 1],
			between: (w) => w.splice(true),
			act: meet
		});
		expect(x.line).to.equal(WAITS);
		const events = x.w.take();
		// As at every start.
		expect(sent(events)).to.deep.equal(['the funding']);
		expect(told(events)).to.deep.equal([`200 CHANNEL_ERROR: ${LOSS}`]);
		x.w.chain.admit(named(x.w, 'the splice'));
		await idle();
		for (let blocks = 0; blocks < 3; blocks++) {
			expect(x.line).to.equal(WAITS);
			await x.restart();
			await x.w.mine();
		}
		expectNoForceClose(x);
	});

	it('claims on the funding of a splice that the copy has, also after a restart', async () => {
		const x = await olderPlain(s, {
			rounds: [1, 1],
			has: (w) => w.splice(true),
			act: meet
		});
		const { w } = x;
		w.chain.admit(named(w, 'the splice'));
		await w.mine();
		w.take();
		await x.restart();
		expect(told(w.take())).to.deep.equal([]);
		closes(w);
		await x.mine(8);
		expect(x.line).to.equal(
			'FORCE_CLOSED older | O 77283 | remote 202 sweeping over | balance 78453 claimed 203'
		);
	});

	for (const [from, end] of [
		[
			'plain',
			'nothing | 1 balance unknown | unknown asset 600001 sweeping | ?'
		],
		[
			'asset',
			'O 84982 | remote 600001 sweeping over | balance 86152 claimed 600002'
		]
	] as const)
		it(`goes on from the type that the channel has now: ${from} before its switch`, async () => {
			const x = await olderSwitched(s, from, meet);
			expect(x.line).to.equal(WAITS);
			await x.restart();
			expectNoForceClose(x);
			closes(x.w);
			await x.mine(8);
			expect(x.line).to.equal('FORCE_CLOSED older | ' + end);
		});

	it('takes all of an old state of the peer that the copy knows', async () => {
		const x = await olderPlain(s, {
			rounds: [1, 1],
			payments: PAYMENTS.slice(0, 1),
			options: { feeratePerKw: 500 },
			act: async (w) => {
				await meet(w);
				w.chain.admit(w.peersOld);
			}
		});
		await x.mine(8);
		expect(x.line).to.equal(
			'FORCE_CLOSED older | O 136550 | remote 201 sweeping over | balance 89050 claimed 202, penalty 50000 claimed 201'
		);
	});

	it('claims from the close of the peer also where its owner asked for the old exit before', async () => {
		const x = await olderPlain(s, {
			rounds: [1, 1],
			act: (w) => {
				w.take();
				// Nothing says yet that it is an old one.
				expect(w.forceClose()).to.deep.equal({ ok: true });
				expect(sent(w.take())).to.include('our old commitment');
				w.forgetAll();
				closes(w);
			}
		});
		await x.mine(2);
		await x.restart();
		await x.mine(6);
		expect(x.line).to.equal(
			'FORCE_CLOSED | O 87783 | remote 201 sweeping over | balance 88953 claimed 202'
		);
		expect(finalDataLoss(x.w.store, x.w.id)).to.equal(undefined);
	});

	it('sends no exit that an earlier release asked for, which does not read the mark of an asset channel', async () => {
		const x = await olderAsset(s, { bare: true, act: meet });
		const { w } = x;
		asksForExit(w);
		await x.restart();
		expect(x.line).to.equal(WAITS);
		await x.mine(2);
		expect(sent(w.take())).to.not.include('our old commitment');
		expectNoForceClose(x);
		closes(w);
		await x.mine(8);
		expect(x.line).to.equal(
			'FORCE_CLOSED older | O 86525 | remote asset 203 sweeping over | balance 87695 claimed 204'
		);
	});

	it('lets go the coins of a child once the server has no close any more, though an earlier release asked for the exit', async () => {
		const x = await olderAsset(s, {
			bare: true,
			act: meet,
			options: {
				rules: true,
				packages: 'taken',
				estimate: 15,
				coins: [200_000]
			}
		});
		const { w } = x;
		asksForExit(w);
		closes(w);
		await idle();
		const held = frozen(w);
		expect(held).to.have.length(1);
		w.forgetAll();
		await w.block(6);
		expect(frozen(w), '5 blocks').to.include.members(held);
		await w.block(1);
		expect(frozen(w)).to.deep.equal([]);
	});

	it('is told by the mark of an earlier release alone', async () => {
		const x = await olderPlain(s, { ...PAID, before: marks });
		expect(finalDataLoss(x.w.store, x.w.id)).to.equal(undefined);
		expect(x.line).to.equal(WAITS);
		expectNoForceClose(x);
		closes(x.w);
		await x.mine(8);
		expect(x.line).to.equal(
			'FORCE_CLOSED older | O 75577 | remote 201 sweeping over | balance 76747 claimed 202 | 3 payments unknown'
		);
	});

	it('ends a payment of its own as the chain does, and stops no work of a block', async () => {
		const x = await olderPlain(s, {
			rounds: [1, 1],
			payments: PAYMENTS.slice(0, 1),
			has: pays,
			act: meet
		});
		const { w } = x;
		const { node } = w.started!;
		let blocks = 0;
		node.on('block:processed', () => blocks++);
		/** Whether a forward over it goes back: of this payment, and of one that is not in the copy. */
		const failed = (): boolean[] =>
			[0, 7].map((id) =>
				(
					node as unknown as {
						isOutgoingLegTerminallyFailed(out: string, hash: Buffer): boolean;
					}
				).isOutgoingLegTerminallyFailed(`${w.id}:offered-${id}`, HASH)
			);
		await x.mine(3);
		closes(w);
		await x.mine(30);
		w.take();
		expect(payment(w)).to.equal(PaymentStatus.PENDING);
		expect(failed()).to.deep.equal([false, false]);
		await x.mine(110);
		expect(payment(w)).to.equal(PaymentStatus.FAILED);
		expect(failed()).to.deep.equal([true, false]);
		expect(blocks).to.equal(143);
		expect(told(w.take())).to.deep.equal([]);
	});

	it('hears at the start that the peer has settled its payment', async () => {
		const x = await olderPlain(s, {
			rounds: [1, 1],
			payments: PAYMENTS.slice(0, 1),
			has: (w) => {
				pays(w);
				w.settle(0);
			},
			before: marks
		});
		expect(payment(x.w)).to.equal(PaymentStatus.COMPLETED);
		expect(x.line).to.equal(WAITS);
	});

	it('claims a payment that it forwarded once the next node has settled it', async () => {
		const next = 'ab'.repeat(32);
		const x = await olderPlain(s, {
			rounds: [1, 1],
			payments: [{ received: true, held: true, sat: 9_000, expiry: 240 }],
			has: ({ store, id }) =>
				store.saveForwardedHtlc(
					next + ':offered-3',
					Buffer.from(id, 'hex'),
					0n
				),
			act: meet
		});
		const { w } = x;
		const node = w.started!.node as unknown as {
			forwardedHtlcs: Map<string, object>;
			failForwardUpstream(
				out: string,
				forward: object,
				...rest: unknown[]
			): boolean;
			handleHtlcFulfilled(id: Buffer, htlcId: bigint, preimage: Buffer): void;
		};
		const [[out, forward]] = node.forwardedHtlcs;
		const id = Buffer.from(next, 'hex');
		w.take();
		// A word of failure cannot go back over it, and nothing is forgotten.
		expect(
			node.failForwardUpstream(out, forward, id, 3n, Buffer.alloc(292), true)
		).to.equal(false);
		expect(node.forwardedHtlcs.size).to.equal(1);
		node.handleHtlcFulfilled(id, 3n, preimageOf(0));
		closes(w);
		await x.mine(8);
		expect(x.line).to.equal(
			'FORCE_CLOSED older | O 95314 | remote 201 sweeping over | balance 88884 claimed 202, received 9000 claimed 202'
		);
		expect(told(w.take())).to.deep.equal([]);
	});

	it('is not made up by a server: a commitment needs the signature of the funding key', async () => {
		const x = await plainClose(s, {});
		const { w } = x;
		const made = w.peers.clone();
		// The number of a later state, and the signature of this one.
		made.locktime ^= 16;
		w.inBlock(made, 201);
		await w.block();
		expect(x.row.localDataLoss).to.equal(undefined);
		expect(finalDataLoss(w.store, w.id)).to.equal(undefined);
		await w.reorganise(1, true);
		w.take();
		expect(w.forceClose()).to.deep.equal({ ok: true });
		expect(sent(w.take())).to.include('our commitment');
	});

	it('is not told by what the data has signed for the peer', async () => {
		for (const kind of ['plain', 'asset'] as const) {
			const p =
				kind === 'plain'
					? await conversionPair(s, 'plain')
					: (await run(s, 6)).p;
			// This side does not get what the peer answers to its signatures.
			p.link.drop({
				from: 1,
				name: kind === 'plain' ? 'REVOKE_AND_ACK' : 'COMMITMENT_SIGNED'
			});
			if (kind === 'plain')
				expect(p.managers[0].updateChannelFee(p.channelId, 700).ok).to.equal(
					true
				);
			else
				await p.managers[0].startAssetSpliceUpdate(p.channelId, [
					{ kind: 'fee', feeratePerKw: 1900 }
				]);
			await p.settle();
			const exits = [0, 1].map((i) =>
				Transaction.fromBuffer(
					p.stores[i].loadFinalFundingExits(p.id).slice(-1)[0].exit
				)
			);
			// The peer has the next state, this side only its own signature for it.
			expect(exits.map(({ locktime }) => locktime & 1)).to.deep.equal(
				[exits[0].locktime & 1, 1 - (exits[0].locktime & 1)],
				kind
			);
			expect(
				laterCommitment(
					{ storage: p.stores[0], root: p.roots[0] },
					p.id,
					exits[1]
				),
				kind
			).to.equal(undefined);
		}
	});

	it('is not told by a splice, in whatever form its starter gives it', async () => {
		// The one that starts it names its lock time and the sequence of the input
		// that both hold: here those of a commitment (BOLT 3).
		// eslint-disable-next-line @typescript-eslint/no-require-imports
		const transcript = require('../../src/lightning/channel/final-splice-transcript');
		const made = transcript.localSpliceContributions;
		const stub = sinon
			.stub(transcript, 'localSpliceContributions')
			.callsFake((...args: unknown[]) =>
				made(...args).map((message: { type: number; payload: Buffer }) =>
					message.type === MessageType.TX_ADD_INPUT
						? {
								...message,
								payload: encodeTxAddInputMessage({
									...decodeTxAddInputMessage(message.payload, {
										taproot: true
									}),
									sequence: 0x80000001
								})
						  }
						: message
				)
			);
		let x: Watched;
		try {
			x = await plainClose(s, {
				before: (w) => w.splice(true, undefined, 0x20000001)
			});
		} finally {
			stub.restore();
		}
		const { w } = x;
		const splice = named(w, 'the splice');
		expect([splice.locktime, splice.ins[0].sequence]).to.deep.equal([
			0x20000001, 0x80000001
		]);
		expect(
			laterCommitment(
				{ storage: w.store, root: w.pair.sides[0].root },
				w.id,
				splice
			)
		).to.equal(undefined);
		w.chain.admit(splice);
		await idle();
		await x.mine(3);
		const healthy = 'AWAITING_REESTABLISH | L 79500';
		expect(x.line).to.equal(healthy);
		w.stop();
		await x.start();
		expect(x.line).to.equal(healthy);
	});

	it('says once that a splice of an asset channel is at its margin, where it can take no exit', async () => {
		const x = await olderAsset(s, {
			payments: [{ ...UNITS[0], expiry: START + 20 }],
			known: true,
			back: authorisesSplice,
			act: meet
		});
		x.w.take();
		await x.mine(6);
		const events = x.w.take();
		expect(told(events)).to.deep.equal([
			'202 CHANNEL_ERROR: Asset splice reached its HTLC quiescence deadline'
		]);
		expect(sent(events)).to.deep.equal([]);
	});

	it('is not the only one whose balance is unknown: an asset channel that is to be reconciled is too', async () => {
		const x = await assetClose(s, {});
		const { store } = x.w;
		const info = store.loadAssetSpliceFundingInfo.bind(store);
		store.loadAssetSpliceFundingInfo = (...args): ReturnType<typeof info> => ({
			...info(...args),
			reconciliation: true
		});
		expect(x.line).to.equal(
			'ERRORED | nothing | 1 balance unknown | unknown unseen pending | ?'
		);
	});

	it('tells a payment by its amount too', async () => {
		const x = await olderPlain(s, { ...PAID, act: meet });
		const { store, pair, id } = x.w;
		const runtime = { storage: store, root: pair.sides[0].root };
		const { htlcs } = store.loadFinalResolutionStates(id, true)!.local;
		const found = (more: bigint): unknown[] => {
			const { view, later } = laterCommitment(
				runtime,
				id,
				latest(x.w),
				htlcs.map((h) => ({ ...h, amountMsat: h.amountMsat + more }))
			)!;
			return [view.htlcs.length, later.unknownPayments];
		};
		expect(found(0n)).to.deep.equal([3, 0]);
		expect(found(1000n)).to.deep.equal([0, 3]);
	});

	it('tells two equal parts of a payment apart', async () => {
		const part = { sat: 9_000, expiry: 230, n: 0 };
		const x = await olderPlain(s, {
			rounds: [1, 1],
			payments: [part, part],
			act: meet
		});
		const { store, pair, id } = x.w;
		const [first, second] = store.loadFinalResolutionStates(id, true)!.local
			.htlcs;
		// Both commitments of the copy have the first, and one has the second.
		const { view } = laterCommitment(
			{ storage: store, root: pair.sides[0].root },
			id,
			latest(x.w),
			[first, first, second]
		)!;
		expect(view.htlcs.map(({ htlc }) => htlc.id)).to.deep.equal([0n, 1n]);
	});
});
