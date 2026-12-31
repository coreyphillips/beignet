/**
 * This side's exit for the time limit of a payment waits for the word of its
 * peer (#2434). The data here can be older than the peer's. The payment was
 * settled long ago then, and the exit is an old commitment, which can cost the
 * whole balance. A peer that has spoken since the start says that it is not so,
 * and the exit goes out at once, as in every other test. Without its word the
 * exit goes out too, once the wait is over. The wait begins 6 blocks before the
 * exit is due, so that a wallet that runs loses none of the blocks for its claim.
 */
import { expect } from 'chai';
import sinon from 'sinon';
import { finalDataLoss } from '../../src/lightning/storage/final-data-loss';
import {
	OUT_CARRIER,
	acrossWorld
} from './helpers/asset-payments-forward-across';
import {
	exitTx,
	onChainWorld,
	outputOfValue,
	PERMISSIVE,
	standIn
} from './helpers/asset-payments-chain';
import { withPaymentsSwitch } from './helpers/asset-payments-round';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import { scratch, type Scratch } from './helpers/channel-type-pairs';
import { assetClose, type IAssetPayment } from './helpers/closed-asset';
import { plainClose, type Watched } from './helpers/closed-channel';
import { conversionInit } from './helpers/conversion-managers';
import {
	exitWorld,
	FUNDED_AT,
	idle,
	preimageOf,
	sentAt,
	START,
	told,
	type ExitWorld,
	type IExitWorldOptions,
	type IOpenPayment
} from './helpers/final-exit-world';
import {
	forwards,
	meet,
	olderAsset,
	olderPlain,
	pays,
	type IOlder
} from './helpers/older-data';

const OURS = 'our commitment';
const OLD = 'our old commitment';
const ROW = 'final-exit-wanted/';
const MINUTE = 60_000;
const sat = 20_000;

interface IKind {
	payments: IOpenPayment[];
	/** What the node knows of the first. */
	knows?: (w: ExitWorld) => void;
	/** The block that has the exit when the peer stays away. */
	at: number;
	/** What the owner sees in the end. */
	end: string;
	/** The same under mainnet's rules. */
	ruled: string;
}
type Known = Pick<IKind, 'payments' | 'knows'>;
/** The transport of asset splices, as the manager has it. */
interface ISplices {
	watchdog: {
		goes(id: string, limit: number, at: number): boolean;
		close(id: string): void;
	};
}
const spliceOf = ({ started }: ExitWorld): ISplices =>
	(started!.node.getChannelManager() as unknown as { assetSplice: ISplices })
		.assetSplice;
type IOld = Known & Pick<IOlder, 'before'>;

const SENT = { sat, expiry: START - 6 };
const received = (left: number): IOpenPayment[] => [
	{ received: true, sat, expiry: START + left }
];
/** One that goes on what came in with `left` blocks to its own time limit. */
const forwarded = (left: number): Known => ({
	payments: [
		SENT,
		{ received: true, held: true, sat: 21_000, expiry: START + left }
	],
	knows: forwards
});

/** Each kind of payment, wanted on the chain from the first block on. */
const KINDS: Record<string, IKind> = {
	'that this side sent for itself': {
		payments: [SENT],
		knows: pays,
		at: START + 144,
		end: 'FORCE_CLOSED | O 83968 | local HTLC_EXPIRY_FORCE_CLOSE 345 sweeping over | balance 68998 claimed 406, sent 2nd 20000 claimed 407',
		ruled:
			'FORCE_CLOSED | O 86146 | local HTLC_EXPIRY_FORCE_CLOSE 345 sweeping over | balance 68998 claimed 406, sent 2nd 20000 claimed 407'
	},
	'to this side': {
		payments: received(18),
		at: START + 6,
		end: 'FORCE_CLOSED | O 103818 | local HTLC_CLAIM_FORCE_CLOSE 207 sweeping over | balance 88998 claimed 268, received 2nd 20000 claimed 269',
		ruled:
			'FORCE_CLOSED | O 102168 | local HTLC_CLAIM_FORCE_CLOSE 207 sweeping over | balance 88998 claimed 268, received 2nd 20000 claimed 269'
	},
	'that this side forwarded': {
		...forwarded(34),
		at: START + 6,
		end: 'FORCE_CLOSED | O 83917 | local HTLC_EXPIRY_FORCE_CLOSE 207 sweeping over | balance 68947 claimed 268, sent 2nd 20000 claimed 269',
		ruled:
			'FORCE_CLOSED | O 81888 | local HTLC_EXPIRY_FORCE_CLOSE 207 sweeping over | balance 68947 claimed 268, sent 2nd 20000 claimed 269'
	}
};
const OWN = KINDS['that this side sent for itself'];
const TO_US = KINDS['to this side'];

describe("An exit for a payment's time limit and the word of the peer", function () {
	this.timeout(300_000);
	let s: Scratch;
	let clock: sinon.SinonFakeTimers;
	before((): void => {
		conversionInit();
	});
	beforeEach((): void => {
		s = scratch('final-exit-word-');
		clock = sinon.useFakeTimers({ now: 1_700_000_000_000, toFake: ['Date'] });
	});
	afterEach((): void => {
		clock.restore();
		s.release();
	});

	/** `n` blocks, ten minutes apart. */
	const blocks = async (w: ExitWorld, n: number): Promise<void> => {
		for (let i = 0; i < n; i++) {
			clock.tick(10 * MINUTE);
			await w.block();
		}
	};
	const minute = async (w: ExitWorld): Promise<void> => {
		clock.tick(MINUTE);
		await w.minute();
	};
	const exits = (w: ExitWorld, name = OURS): number[] => sentAt(w.take(), name);
	/** The block that has the claim of the received payment of `value` sats. */
	const claimedAt = ({ chain, ours }: ExitWorld, value = sat): number => {
		const by = chain.spender(
			ours.getId(),
			ours.outs.findIndex((out) => out.value === value)
		);
		return (by && chain.confirmed.get(by)?.height) || Infinity;
	};
	const row = ({ store, id }: ExitWorld): unknown => {
		const value = store.loadMetadata(ROW + id);
		return value && JSON.parse(value);
	};
	/** A channel with open payments, whose peer is away. */
	const away = async (
		{ payments, knows }: Known,
		options: Partial<IExitWorldOptions> = {}
	): Promise<ExitWorld> => {
		const w = exitWorld(s, {
			rules: false,
			payments,
			peerAway: true,
			...options
		});
		knows?.(w);
		await w.start();
		return w;
	};

	for (const [kind, { payments, knows, at, end, ruled }] of Object.entries(
		KINDS
	))
		for (const rules of [false, true])
			it(`goes out for a payment ${kind} while the peer stays away, and its claim is in time${
				rules ? ", under mainnet's rules" : ''
			}`, async () => {
				const x: Watched = await plainClose(s, {
					options: { payments, peerAway: true, rules },
					before: knows,
					...(payments[1] && { refund: [payments[1].expiry, 21_000] })
				});
				const { w } = x;
				await minute(w);
				await blocks(w, at - START - 1);
				expect(exits(w)).to.deep.equal([]);
				await blocks(w, 1);
				expect(exits(w)).to.include(at);
				for (let i = 0; i < 100; i++) {
					clock.tick(10 * MINUTE);
					await x.mine(1);
				}
				expect(x.line).to.equal(rules ? ruled : end);
			});

	it('goes out with 12 blocks left at the latest, after one block with fewer, and after the first minute with 1 or 2', async () => {
		for (const [left, at] of [
			[17, 5],
			[14, 2],
			[13, 1],
			[3, 1],
			[2, 0],
			[1, 0],
			// It is late then, and the data here can well be older.
			[0, 1],
			[-1, 1]
		]) {
			// The time limit of a forward is that of the payment it came in with.
			for (const kind of [{ payments: received(left) }, forwarded(left)]) {
				const w = await away(kind);
				expect(exits(w), `${left} left, at once`).to.deep.equal([]);
				await minute(w);
				await blocks(w, 6);
				expect(exits(w), `${left} left`).to.deep.equal([START + at]);
				w.stop();
			}
		}
	});

	for (const left of [2, 3])
		for (const rules of [false, true])
			it(`has its claim in a block by the time limit where a run begins with ${left} left${
				rules ? ", under mainnet's rules" : ''
			}`, async () => {
				const { w } = await plainClose(s, {
					options: { payments: received(left), peerAway: true, rules }
				});
				await minute(w);
				for (let i = 0; i < left; i++) {
					clock.tick(10 * MINUTE);
					await w.mine();
				}
				expect(claimedAt(w)).to.equal(START + left);
			});

	it('takes no block of a wallet that runs, and its row says it up to 6 blocks ahead', async () => {
		for (const { payments, knows, out } of [
			{ ...TO_US, out: START },
			{ ...KINDS['that this side forwarded'], out: START },
			// Its 144 blocks count from the time limit itself.
			{ ...OWN, out: START + 138 }
		]) {
			const w = await away(
				{ payments, knows },
				{ at: { funded: FUNDED_AT, start: START - 8 } }
			);
			await minute(w);
			await blocks(w, 1);
			expect(w.row.exit).to.equal(undefined);
			expect(row(w)).to.equal(null);
			await blocks(w, 1);
			expect(w.row.exit).to.include({ waitsFor: 'peer', untilHeight: out });
			await blocks(w, out - START + 5);
			expect(exits(w)).to.deep.equal([]);
			await blocks(w, 1);
			expect(exits(w)).to.deep.equal([out]);
			w.stop();
		}
	});

	it('never makes the exit go sooner, however few blocks its payment leaves', async () => {
		for (const kind of [
			// A ceiling at the time limit itself, as a swap has it.
			{ payments: [SENT], knows: (w: ExitWorld) => pays(w, SENT.expiry) },
			// A forward with 4 blocks between the two.
			forwarded(-2)
		]) {
			const w = await away(kind, {
				at: { funded: FUNDED_AT, start: START - 8 }
			});
			await minute(w);
			await blocks(w, 7);
			expect(w.row.exit).to.include({ waitsFor: 'peer', untilHeight: START });
			expect(exits(w)).to.deep.equal([]);
			await blocks(w, 1);
			expect(exits(w)).to.deep.equal([START]);
			w.stop();
		}
	});

	it('is in time also where the blocks are dear, for a wallet that runs', async () => {
		const x = await plainClose(s, {
			options: {
				payments: [{ received: true, sat: 40_000, expiry: START + 26 }],
				peerAway: true,
				rules: true,
				estimate: 8
			}
		});
		const { w } = x;
		w.blockRate = 27.6;
		await minute(w);
		for (let i = 0; i < 26; i++) {
			clock.tick(10 * MINUTE);
			await x.mine(1);
		}
		expect(exits(w)[0]).to.equal(START + 8);
		expect(claimedAt(w, 40_000)).to.be.at.most(START + 26);
	});

	it('counts for each payment from its own first block', async () => {
		const w = await away({
			payments: [SENT, { received: true, sat, expiry: START + 30 }],
			knows: pays
		});
		await minute(w);
		await blocks(w, 6);
		// The wait of the first ends long after that of the second.
		expect(row(w)).to.deep.equal({ 'local/0': START, 'peer/0': START + 6 });
		await blocks(w, 5);
		expect(exits(w)).to.deep.equal([]);
		await blocks(w, 1);
		expect(exits(w)).to.deep.equal([START + 12]);
	});

	it('waits as short for a payment that a swap hangs on, and for one that the node cannot place', async () => {
		for (const swap of [true, false]) {
			const w = await away({
				payments: [SENT],
				knows: (world) => (swap ? pays(world) : undefined)
			});
			if (swap)
				Object.assign(w.started!.node, {
					swapLedger: { byPaymentHash: () => [{}], unresolved: () => [] }
				});
			await minute(w);
			await blocks(w, 7);
			expect(exits(w)).to.deep.equal([START + 6]);
			w.stop();
		}
	});

	it('waits as short for a payment with a ceiling for its time limit, also after a restart', async () => {
		for (const [ceiling, at] of [
			[START + 40, 6],
			[START + 14, 2],
			[START + 2, 0]
		])
			for (const restarts of [false, true]) {
				const w = await away({
					payments: [SENT],
					knows: (world) => pays(world, ceiling)
				});
				if (restarts) {
					w.stop();
					await w.start();
				}
				await minute(w);
				await blocks(w, 7);
				expect(exits(w)).to.deep.equal([START + at]);
				w.stop();
			}
	});

	it('goes out a minute after the word of a peer that does not settle, also in a run without a block', async () => {
		const w = await away(OWN);
		await minute(w);
		await blocks(w, 3);
		await meet(w);
		clock.tick(MINUTE / 2);
		await w.block();
		expect(exits(w), 'the peer has time to settle').to.deep.equal([]);
		await minute(w);
		expect(exits(w)).to.deep.equal([START + 4]);
		await minute(w);
		expect(row(w)).to.equal(null);
	});

	it('goes out a minute after the first word also of a peer that comes and goes', async () => {
		const w = await away(OWN);
		await minute(w);
		for (let n = 0; n < 2; n++) {
			await meet(w);
			w.started!.node.getChannelManager().handlePeerDisconnected(
				w.pair.sides[1].binding.nodeId
			);
			clock.tick(MINUTE / 2);
		}
		expect(exits(w)).to.deep.equal([]);
		await w.minute();
		expect(exits(w)).to.deep.equal([START]);
	});

	it('stays away once the peer has come back and settled', async () => {
		const w = await away(OWN);
		await minute(w);
		await blocks(w, 3);
		expect(row(w)).to.deep.equal({ 'local/0': START });
		w.settle(0);
		await meet(w);
		await blocks(w, 200);
		expect(exits(w)).to.deep.equal([]);
		expect(row(w)).to.equal(null);
	});

	it('counts the blocks from the first one that wanted it, over runs of a minute', async () => {
		for (const { payments, knows, at } of Object.values(KINDS)) {
			const w = await away({ payments, knows });
			await minute(w);
			for (const height of [at - 3, at - 1]) {
				w.stop();
				w.chain.height = height;
				clock.tick((height - START) * 10 * MINUTE);
				await w.start();
				await minute(w);
				expect(row(w)).to.deep.equal({
					[payments[0].received ? 'peer/0' : 'local/0']: START
				});
			}
			w.stop();
			w.chain.height = at + 3;
			await w.start();
			expect(exits(w), 'before the peer had its minute').to.deep.equal([]);
			await w.block();
			expect(exits(w), 'at a block within it').to.deep.equal([]);
			await minute(w);
			expect(exits(w)).to.deep.equal([at + 4]);
			await blocks(w, 1);
			expect(row(w)).to.equal(null);
			w.stop();
		}
	});

	it('gives the peer its minute again after the machine slept', async () => {
		const w = await away(TO_US);
		await minute(w);
		clock.tick(5 * 60 * MINUTE);
		w.chain.height += 30;
		await w.block();
		expect(exits(w)).to.deep.equal([]);
		await minute(w);
		expect(exits(w)).to.deep.equal([START + 31]);
	});

	it('does not wait where a person asks for it', async () => {
		const w = await away(OWN);
		await minute(w);
		w.take();
		expect(w.forceClose()).to.deep.equal({ ok: true });
		expect(exits(w)).to.deep.equal([START]);
		expect(w.row.exit).to.equal(undefined);
		await blocks(w, 1);
		expect(row(w)).to.equal(null);
	});

	it('is told by the row of the channel, with the block at which it goes out, and by the log', async () => {
		for (const rules of [false, true]) {
			const w = await away(OWN, { rules });
			const waits = { waitsFor: 'peer', since: Date.now(), untilHeight: 344 };
			expect(w.row.exit, 'in the first minute').to.equal(undefined);
			await minute(w);
			waits.since = Date.now();
			expect(w.row.exit).to.deep.equal(waits);
			await blocks(w, 2);
			expect(w.row.exit).to.deep.equal(waits);
			await meet(w);
			expect(w.row.exit).to.equal(undefined);
			await minute(w);
			expect(
				w.logs
					.filter(({ action }) => action === 'final_exit_waits')
					.map(({ data: { waitsFor, reason } }) => [waitsFor, reason])
			).to.deep.equal([
				['peer', 'until block 344'],
				[null, undefined],
				...(rules
					? [
							['server', undefined],
							['block', undefined]
					  ]
					: [])
			]);
			w.stop();
		}
		// The first look of a start has margins of its own, and tells no block by them.
		const w = await away({ payments: received(10) });
		expect(w.row.exit).to.equal(undefined);
		await minute(w);
		expect(w.row.exit).to.include({ waitsFor: 'peer', untilHeight: START + 1 });
	});

	it('ends also where the store does not take the row, and where its height is one that the chain does not have', async () => {
		const w = await away(TO_US);
		await minute(w);
		w.stop();
		w.store.saveMetadata(ROW + w.id, JSON.stringify({ 'peer/0': 9_999 }));
		await w.start();
		w.store.saveMetadata = (): never => {
			throw new Error('disk I/O error');
		};
		await minute(w);
		w.take();
		await blocks(w, 6);
		expect(exits(w)).to.deep.equal([START + 6]);
	});

	describe('with data that is older than the peer says', () => {
		const older = ({ payments, knows, before }: IOld): Promise<Watched> =>
			olderPlain(s, { rounds: [1, 1], payments, has: knows, before });

		for (const [kind, known] of [
			['that this side sent for itself', OWN],
			[
				'to this side',
				{
					// Close to its end, where the start itself wanted the exit.
					payments: received(5).map((p) => ({ ...p, held: true })),
					before: (w): void => w.release(0n, 0)
				}
			],
			['that this side forwarded', forwarded(34)]
		] as [string, IOld][])
			it(`signs nothing for a payment ${kind}: the peer is there after 30 seconds`, async () => {
				const x = await older(known);
				const { w } = x;
				expect(told(w.take())).to.deep.equal([]);
				clock.tick(20_000);
				await w.block();
				clock.tick(10_000);
				await meet(w);
				expect(finalDataLoss(w.store, w.id)).to.not.equal(undefined);
				await minute(w);
				await blocks(w, 200);
				expect(exits(w, OLD)).to.deep.equal([]);
				expect(x.line).to.equal(
					'ERRORED older | nothing | 1 balance unknown | unknown unseen pending | ?'
				);
			});

		it('signs nothing for a payment of its own: the peer is away for a day', async () => {
			const x = await older(OWN);
			const { w } = x;
			await minute(w);
			await blocks(w, 143);
			await meet(w);
			await blocks(w, 60);
			expect(exits(w, OLD)).to.deep.equal([]);
			expect(finalDataLoss(w.store, w.id)).to.not.equal(undefined);
		});
	});

	describe('on an asset channel', () => {
		/** Each payment has units, and this time limit. */
		const expiry = 219;
		const sent = { n: 0, sat: 12_000, units: 3n, expiry };
		interface IAssetKind extends Pick<IKind, 'at' | 'end' | 'knows'> {
			payments: IAssetPayment[];
			start: number;
		}
		const ASSET_KINDS: Record<string, IAssetKind> = {
			'that this side sent for itself': {
				payments: [sent],
				knows: pays,
				start: 225,
				at: 225 + 144,
				end: 'FORCE_CLOSED | O -2690 | local HTLC_EXPIRY_FORCE_CLOSE asset 370 sweeping over | balance* 76085 claimed 431, sent* 2nd 12000 claimed 432'
			},
			'to this side': {
				payments: [{ n: 1, received: true, sat: 9_000, units: 1n, expiry }],
				start: 201,
				at: 207,
				end: 'FORCE_CLOSED | O -5755 | local HTLC_CLAIM_FORCE_CLOSE asset 208 sweeping over | balance* 88085 claimed 269, received* 2nd 9000 claimed 270'
			},
			'that this side forwarded': {
				payments: [
					sent,
					{
						n: 1,
						received: true,
						held: true,
						sat: 13_000,
						units: 3n,
						expiry: expiry + 40
					}
				],
				knows: forwards,
				start: 225,
				at: 231,
				end: 'FORCE_CLOSED | O -2690 | local HTLC_EXPIRY_FORCE_CLOSE asset 232 sweeping over | balance* 75896 claimed 293, sent* 2nd 12000 claimed 294'
			}
		};
		const from = (start: number): Partial<IExitWorldOptions> => ({
			peerAway: true,
			at: { funded: FUNDED_AT, start }
		});

		for (const [kind, { payments, knows, start, at, end }] of Object.entries(
			ASSET_KINDS
		)) {
			it(`goes out for a payment ${kind} while the peer stays away, and its claim is in time`, async () => {
				const x = await assetClose(s, {
					payments,
					options: from(start),
					before: knows,
					...(payments[1] && { refund: [payments[1].expiry, 13_000] })
				});
				const { w } = x;
				await minute(w);
				await blocks(w, at - start - 1);
				expect(exits(w)).to.deep.equal([]);
				expect(w.row.exit).to.include({ waitsFor: 'peer', untilHeight: at });
				await blocks(w, 1);
				expect(exits(w)).to.include(at);
				for (let i = 0; i < 80; i++) {
					clock.tick(10 * MINUTE);
					await x.mine(1);
				}
				expect(x.line).to.equal(end);
			});

			it(`signs nothing for a payment ${kind} with data that is older than the peer says`, async () => {
				const x = await olderAsset(s, {
					known: true,
					payments,
					has: knows,
					options: from(start)
				});
				const { w } = x;
				clock.tick(20_000);
				await w.block();
				clock.tick(10_000);
				await meet(w);
				await minute(w);
				await blocks(w, at - start + 10);
				expect(exits(w, OLD)).to.deep.equal([]);
				expect(finalDataLoss(w.store, w.id)).to.not.equal(undefined);
			});
		}

		it('counts for each payment from its own first block', async () => {
			const { w } = await assetClose(s, {
				payments: [
					sent,
					{ n: 1, received: true, sat: 9_000, units: 1n, expiry: expiry + 22 }
				],
				options: from(expiry - 3),
				before: pays
			});
			await minute(w);
			await blocks(w, 3);
			expect(row(w)).to.deep.equal({
				'peer/0': expiry - 2,
				'local/0': expiry
			});
			await blocks(w, 3);
			expect(exits(w)).to.deep.equal([]);
			await blocks(w, 1);
			expect(exits(w)).to.deep.equal([expiry + 4]);
		});

		it('waits also where a splice under way wants the exit, from 6 blocks before on', async () => {
			// Its preimage is not here, so that nothing else wants the exit.
			const { payments, start } = ASSET_KINDS['to this side'];
			const { w } = await assetClose(s, {
				payments: payments.map((p) => ({ ...p, held: true })),
				options: from(start - 6)
			});
			const { watchdog } = spliceOf(w);
			await minute(w);
			for (const [passed, goes] of [
				[0, false],
				[5, false],
				[1, true]
			] as [number, boolean][]) {
				await blocks(w, passed);
				expect(watchdog.goes(w.id, expiry, start)).to.equal(goes);
			}
			expect(w.row.exit).to.equal(undefined);
			watchdog.close(w.id);
			await idle();
			expect(exits(w)).to.deep.equal([start]);
		});
	});

	describe('on a forward between two asset channels', () => {
		withAssetOpens();
		let close: (() => void) | undefined;
		afterEach(() => {
			close?.();
			close = undefined;
		});

		it('leaves the incoming channel open, with 40 blocks between the two and one rise for the close and for the timeout', async () => {
			await withPaymentsSwitch(async () => {
				const { w, book } = await onChainWorld((beforeRestore) =>
					acrossWorld(s, { generation: 5, beforeRestore })
				);
				close = (): void => w.close();
				// A block takes only what the test puts in it.
				for (const chain of book.chains.values()) {
					const mine = chain.mine.bind(chain);
					chain.mine = (tx, judge): number =>
						mine(tx, judge, (txid) => txid === tx?.getId());
				}
				const { second, p } = w;
				const { ok, id, cltv, outgoingCltv } = w.cAdd({
					scid: second.alias(),
					preimage: preimageOf(7)
				});
				expect([ok, cltv - outgoingCltv]).to.deep.equal([true, 40]);
				await w.settle();
				// The peer of the second channel has gone, and has not spoken in this run.
				second.cut();
				const { finalTransport } = w.B.manager as unknown as {
					finalTransport: { heardAt(channel: string): number | undefined };
				};
				finalTransport.heardAt = (channel): number | undefined =>
					channel === second.id ? undefined : 0;
				const closed = (channel: string): boolean =>
					!!w.B.store.loadFinalDaemonOpening(channel)?.exitToBroadcast;
				const until = async (height: number): Promise<void> => {
					while (w.tip() < height) {
						clock.tick(10 * MINUTE);
						await book.advanceTo(w.tip() + 1);
					}
				};
				await book.advanceTo(outgoingCltv - 1);
				await until(outgoingCltv + 5);
				expect(closed(second.id)).to.equal(false);
				await until(outgoingCltv + 6);
				expect(closed(second.id)).to.equal(true);
				// Each misses a block, and is in the next but one.
				const parent = exitTx(w.B.store, second.id);
				await until(outgoingCltv + 8);
				expect(await book.mine(parent)).to.equal(outgoingCltv + 9);
				await until(outgoingCltv + 11);
				await book.mine(
					standIn(parent, outputOfValue(parent, Number(OUT_CARRIER / 1000n))),
					PERMISSIVE
				);
				await until(cltv - 18);
				expect(w.cFailed.map((text) => text.split(' ')[0])).to.deep.equal([
					String(id)
				]);
				expect(closed(p.id)).to.equal(false);
			});
		});
	});
});
