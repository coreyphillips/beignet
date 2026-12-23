/**
 * Route search weighs the chance that each channel holds the liquidity a
 * payment needs, learned from the channel's size and from past payments.
 */

import { expect } from 'chai';
import crypto from 'crypto';
import { NetworkGraph } from '../../src/lightning/gossip/network-graph';
import {
	findMultiPathRoute,
	findRoute,
	findRouteToBlindedPath
} from '../../src/lightning/gossip/pathfinding';
import { MissionControl } from '../../src/lightning/gossip/mission-control';
import {
	encodeShortChannelId,
	IRoute,
	MESSAGE_FLAG_HTLC_MAX
} from '../../src/lightning/gossip/types';
import { BITCOIN_CHAIN_HASH } from '../../src/lightning/channel/types';
import { LightningNode } from '../../src/lightning/node/lightning-node';
import {
	PaymentDirection,
	PaymentStatus
} from '../../src/lightning/node/types';
import { FeatureFlags } from '../../src/lightning/features/flags';
import {
	createFailureMessage,
	wrapFailureMessage
} from '../../src/lightning/onion/failures';
import {
	INCORRECT_OR_UNKNOWN_PAYMENT_DETAILS,
	TEMPORARY_CHANNEL_FAILURE,
	UNKNOWN_NEXT_PEER
} from '../../src/lightning/onion/types';

const HOUR = 3_600_000;
const SCID = 'aa'.repeat(8);
const CAPACITY = 1_000_000_000n;

function makeNodeId(suffix: number): Buffer {
	const buf = Buffer.alloc(33, 0);
	buf[0] = 0x02;
	buf[32] = suffix;
	return buf;
}

function makeScid(block: number): Buffer {
	return encodeShortChannelId({ block, txIndex: 0, outputIndex: 0 });
}

/** Announce lo-hi (lo < hi) with the same policy in both directions. */
function addChannel(
	graph: NetworkGraph,
	lo: Buffer,
	hi: Buffer,
	block: number,
	feeBaseMsat: number,
	htlcMaximumMsat: bigint
): string {
	const scid = makeScid(block);
	graph.addChannelAnnouncement({
		nodeSignature1: Buffer.alloc(64),
		nodeSignature2: Buffer.alloc(64),
		bitcoinSignature1: Buffer.alloc(64),
		bitcoinSignature2: Buffer.alloc(64),
		features: Buffer.alloc(0),
		chainHash: BITCOIN_CHAIN_HASH,
		shortChannelId: scid,
		nodeId1: lo,
		nodeId2: hi,
		bitcoinKey1: Buffer.alloc(33, 2),
		bitcoinKey2: Buffer.alloc(33, 3)
	});
	for (const direction of [0, 1]) {
		graph.applyChannelUpdate({
			signature: Buffer.alloc(64),
			chainHash: BITCOIN_CHAIN_HASH,
			shortChannelId: scid,
			timestamp: 1000,
			messageFlags: MESSAGE_FLAG_HTLC_MAX,
			channelFlags: direction,
			cltvExpiryDelta: 40,
			htlcMinimumMsat: 0n,
			feeBaseMsat,
			feeProportionalMillionths: 0,
			htlcMaximumMsat
		});
	}
	return scid.toString('hex');
}

describe('Liquidity-aware pathfinding', () => {
	const realNow = Date.now;
	let now: number;

	beforeEach(() => {
		now = 1_800_000_000_000;
		Date.now = (): number => now;
	});

	afterEach(() => {
		Date.now = realNow;
	});

	describe('MissionControl estimates', () => {
		let mc: MissionControl;
		const chance = (amount: bigint, direction = 0): number =>
			mc.getCarryProbability(SCID, direction, amount, CAPACITY);

		beforeEach(() => {
			mc = new MissionControl();
		});

		it('falls from 1 to 0 as an unseen channel is asked for more', () => {
			let previous = 1;
			for (let share = 1n; share < 10n; share++) {
				const next = chance((CAPACITY * share) / 10n);
				expect(next).to.be.below(previous);
				previous = next;
			}
			expect(chance(0n)).to.equal(1);
			expect(chance(CAPACITY / 2n)).to.be.closeTo(0.5, 1e-9);
			expect(chance(CAPACITY)).to.equal(0);
		});

		it('takes a forwarded amount as held, and more as likelier', () => {
			const before = chance(500_000_000n);
			mc.recordForwarded(SCID, 0, 400_000_000n);
			expect(chance(400_000_000n)).to.equal(1);
			expect(chance(500_000_000n)).to.be.above(before);
			// Nothing was learned about the other direction.
			expect(chance(500_000_000n, 1)).to.equal(before);
		});

		it('takes a refused amount as out of reach, and less as doubtful', () => {
			const before = chance(100_000_000n);
			mc.recordRefused(SCID, 0, 300_000_000n);
			expect(chance(300_000_000n)).to.equal(0);
			expect(chance(100_000_000n)).to.be.within(0.01, before - 0.01);
			expect(chance(300_000_000n, 1)).to.be.above(0);
		});

		it('believes the newer of two observations that disagree', () => {
			mc.recordRefused(SCID, 0, 300_000_000n);
			mc.recordForwarded(SCID, 0, 400_000_000n);
			expect(chance(400_000_000n)).to.equal(1);
			mc.recordRefused(SCID, 0, 200_000_000n);
			expect(chance(200_000_000n)).to.equal(0);
			expect(chance(1_000n)).to.be.above(0.9);
		});

		it('believes a refusal of less than what just came in', () => {
			const before = chance(100_000_000n, 1);
			mc.recordSettled(SCID, 0, 400_000_000n);
			mc.recordRefused(SCID, 1, 300_000_000n, CAPACITY);
			expect(chance(300_000_000n, 1)).to.equal(0);
			expect(chance(100_000_000n, 1)).to.be.within(0.01, before - 0.01);
			// It fades like any other refusal from there on.
			let previous = 0;
			for (let hour = 1; hour < 16; hour++) {
				now += HOUR;
				const next = chance(300_000_000n, 1);
				expect(next).to.be.above(previous);
				previous = next;
			}
		});

		it('never expects an amount just refused, whatever came before', () => {
			// Park-Miller, so a failure repeats.
			let state = 7;
			const next = (below: number): number =>
				(state = (state * 48_271) % 2_147_483_647) % below;
			for (let i = 0; i < 5_000; i++) {
				const direction = next(2);
				const amount = BigInt(1 + next(500_000_000));
				const step = next(3);
				if (step === 0) mc.recordForwarded(SCID, direction, amount, CAPACITY);
				if (step === 1) mc.recordSettled(SCID, direction, amount, CAPACITY);
				if (step === 2) {
					mc.recordRefused(SCID, direction, amount, CAPACITY);
					expect(chance(amount, direction)).to.be.closeTo(0, 1e-9);
				}
				now += next(HOUR);
			}
		});

		it('moves a settled amount to the other side', () => {
			mc.recordRefused(SCID, 0, 500_000_000n);
			mc.recordSettled(SCID, 0, 300_000_000n);
			// Under 500 was there and 300 left, so 200 cannot be.
			expect(chance(200_000_000n)).to.equal(0);
			expect(chance(100_000_000n)).to.be.within(0.01, 0.99);
			// The other side now holds at least what arrived.
			expect(chance(300_000_000n, 1)).to.equal(1);
		});

		it('keeps a settled payment as evidence for the next one', () => {
			const before = chance(50_000_000n);
			mc.recordSettled(SCID, 0, 50_000_000n);
			expect(chance(50_000_000n)).to.be.within(before + 0.001, 0.999);
		});

		it('forgets with time', () => {
			const fresh = chance(300_000_000n);
			mc.recordRefused(SCID, 0, 300_000_000n);
			now += HOUR;
			const later = chance(300_000_000n);
			expect(later).to.be.within(0.01, fresh - 0.01);
			now += 20 * HOUR;
			expect(chance(300_000_000n)).to.equal(fresh);
		});

		it('halves the gap a small refusal leaves every hour', () => {
			// 1,000 sat refused by a channel of 5,000,000, then 100,000 asked.
			const size = 5_000_000_000n;
			const asked = (): number =>
				mc.getCarryProbability(SCID, 0, 100_000_000n, size);
			const unseen = asked();
			mc.recordRefused(SCID, 0, 1_000_000n, size);
			expect(asked()).to.equal(0);
			now += HOUR;
			expect(asked()).to.be.within(0.85, unseen);

			// A new observation in between does not change how the old one fades.
			const touched = new MissionControl();
			touched.import(mc.export());
			touched.recordForwarded(SCID, 0, 1n, size);
			now += HOUR;
			expect(
				touched.getCarryProbability(SCID, 0, 100_000_000n, size)
			).to.be.closeTo(asked(), 1e-6);
		});

		it('says nothing of a channel of unknown size it has not used', () => {
			expect(mc.getCarryProbability(SCID, 0, CAPACITY)).to.equal(1);
			mc.recordRefused(SCID, 0, 100_000n);
			expect(mc.getCarryProbability(SCID, 0, 25_000n)).to.equal(0.75);
		});

		it('caps the penalty of a direction believed too short', () => {
			// -log10 of the 1% floor is 2, times 10,000 msat plus 1,250 per 2^20.
			mc.recordRefused(SCID, 0, 1n);
			expect(mc.getLiquidityPenalty(SCID, 0, 1_048_576n, CAPACITY)).to.equal(
				22_500n
			);
		});

		it('counts a one-way failure only in its direction', () => {
			mc.recordFailure(SCID, 1_000n, 0);
			expect(mc.getPenalty(SCID, 1_000n, 0)).to.equal(100_000n);
			expect(mc.getPenalty(SCID, 1_000n, 1)).to.equal(0n);
			expect(mc.getPenalty(SCID)).to.equal(100_000n);
			mc.recordFailure(SCID, 1_000n, 1);
			expect(mc.getPenalty(SCID, 1_000n, 1)).to.equal(200_000n);
			expect(mc.getPenalty(SCID, 1_000n, 0)).to.equal(200_000n);
		});

		it('survives export and import, and drops malformed bounds', () => {
			mc.recordRefused(SCID, 0, 300_000_000n);
			mc.recordSettled(SCID, 0, 10_000_000n);
			mc.recordFailure(SCID, 300_000_000n, 0);
			const copy = new MissionControl();
			copy.import(mc.export());
			expect(JSON.parse(copy.export())).to.deep.equal(JSON.parse(mc.export()));
			expect(
				copy.getCarryProbability(SCID, 0, 100_000_000n, CAPACITY)
			).to.equal(chance(100_000_000n));

			const entry = JSON.parse(mc.export())[0];
			entry.liquidity = [{ minMsat: 'x' }, 7];
			copy.import(JSON.stringify([entry]));
			expect(
				copy.getCarryProbability(SCID, 0, CAPACITY / 2n, CAPACITY)
			).to.be.closeTo(0.5, 1e-9);
		});

		it('prunes estimates only once they have expired', () => {
			mc.recordForwarded(SCID, 0, 1_000n);
			expect(mc.prune()).to.equal(0);
			now += 17 * HOUR;
			expect(mc.prune()).to.equal(1);
		});
	});

	describe('route choice', () => {
		// S-X-D is free over a channel little bigger than the payment; S-Y-D
		// costs a 1,000 msat fee over one a hundred times the size.
		const S = makeNodeId(1);
		const X = makeNodeId(2);
		const Y = makeNodeId(3);
		const D = makeNodeId(4);
		const AMOUNT = 100_000_000n;
		let graph: NetworkGraph;
		let scidXD: string;
		let scidYD: string;

		beforeEach(() => {
			graph = new NetworkGraph();
			addChannel(graph, S, X, 100, 0, 10_000_000_000n);
			addChannel(graph, S, Y, 101, 0, 10_000_000_000n);
			scidXD = addChannel(graph, X, D, 102, 0, 120_000_000n);
			scidYD = addChannel(graph, Y, D, 103, 1_000, 10_000_000_000n);
		});

		const route = (
			mc?: MissionControl,
			maxFeeMsat?: bigint,
			amountMsat = AMOUNT
		): IRoute | null =>
			findRoute(
				graph,
				S,
				D,
				amountMsat,
				40,
				20,
				undefined,
				mc,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				maxFeeMsat
			);
		const via = (found: IRoute | null): string | undefined =>
			found?.hops[0].pubkey.toString('hex');

		it('pays a little more for a channel likely to carry the amount', () => {
			expect(via(route())).to.equal(X.toString('hex'));
			expect(via(route(new MissionControl()))).to.equal(Y.toString('hex'));
			// A small amount passes either way, so the free route wins.
			expect(via(route(new MissionControl(), undefined, 100_000n))).to.equal(
				X.toString('hex')
			);
		});

		it('takes the tight channel once it is known to hold the amount', () => {
			const mc = new MissionControl();
			mc.recordForwarded(scidXD, 0, AMOUNT);
			expect(via(route(mc))).to.equal(X.toString('hex'));
		});

		it('gives reliability up before going over the fee cap', () => {
			const mc = new MissionControl();
			expect(route(mc, 1_000n)!.totalFeeMsat).to.equal(1_000n);
			expect(route(mc, 999n)!.totalFeeMsat).to.equal(0n);

			const split = (maxFeeMsat: bigint): bigint =>
				findMultiPathRoute(
					graph,
					S,
					D,
					AMOUNT,
					40,
					4,
					20,
					mc,
					undefined,
					undefined,
					undefined,
					undefined,
					undefined,
					undefined,
					maxFeeMsat
				)!.totalFeeMsat;
			expect(split(1_000n)).to.equal(1_000n);
			expect(split(999n)).to.equal(0n);
		});

		it('keeps failure history when only the estimates cost too much', () => {
			// Z is free like X, and its last failure is worth 50 sat.
			const Z = makeNodeId(5);
			addChannel(graph, S, Z, 104, 0, 10_000_000_000n);
			const scidZD = addChannel(graph, D, Z, 105, 0, 110_000_000n);
			const mc = new MissionControl();
			mc.recordFailure(scidXD);
			expect(via(route(mc, 0n))).to.equal(Z.toString('hex'));
			mc.clear();
			mc.recordFailure(scidZD);
			expect(via(route(mc, 0n))).to.equal(X.toString('hex'));
		});

		it('tries failure history when the estimates leave no route', () => {
			// From X, D is reached for 5,000 msat over a big channel, which S-X
			// has no room for, for 500 over one that failed, or free through Y.
			const g = new NetworkGraph();
			addChannel(g, S, X, 400, 0, AMOUNT + 600n);
			addChannel(g, X, D, 401, 5_000, 10_000_000_000n);
			const failed = addChannel(g, X, D, 402, 500, 110_000_000n);
			addChannel(g, X, Y, 403, 0, 110_000_000n);
			addChannel(g, Y, D, 404, 0, 110_000_000n);
			const mc = new MissionControl();
			mc.recordFailure(failed);
			const found = findRoute(
				g,
				S,
				D,
				AMOUNT,
				40,
				20,
				undefined,
				mc,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				0n
			);
			expect(found!.totalFeeMsat).to.equal(0n);
		});

		it('does not repeat the searches of a split with no first part', () => {
			let visits = 0;
			const getNodeEdges = graph.getNodeEdges.bind(graph);
			graph.getNodeEdges = (nodeId): ReturnType<typeof getNodeEdges> => {
				visits++;
				return getNodeEdges(nodeId);
			};
			const count = (mc?: MissionControl): number => {
				visits = 0;
				const nowhere = makeNodeId(99);
				expect(
					findMultiPathRoute(graph, nowhere, D, AMOUNT, 40, 4, 20, mc)
				).to.equal(null);
				return visits;
			};
			// Each amount is searched once scored and once unscored.
			expect(count(new MissionControl())).to.equal(2 * count());
		});

		it('still returns a route over the cap when there is no other', () => {
			const found = findRoute(
				graph,
				S,
				D,
				AMOUNT,
				40,
				20,
				new Set([scidXD]),
				new MissionControl(),
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				0n
			);
			expect(found!.totalFeeMsat).to.equal(1_000n);
		});

		it('leaves the public hops what a blinded path does not charge', () => {
			const fee = (maxFeeMsat: bigint): bigint =>
				findRouteToBlindedPath(
					graph,
					S,
					{
						introductionNodeId: D,
						blindingPoint: makeNodeId(9),
						blindedHops: [
							{ blindedNodeId: makeNodeId(10), encryptedData: Buffer.alloc(1) },
							{ blindedNodeId: makeNodeId(11), encryptedData: Buffer.alloc(1) }
						]
					},
					{
						feeBaseMsat: 500,
						feeProportionalMillionths: 0,
						cltvExpiryDelta: 0,
						htlcMinimumMsat: 0n,
						htlcMaximumMsat: CAPACITY,
						features: Buffer.alloc(0)
					},
					AMOUNT,
					40,
					20,
					undefined,
					new MissionControl(),
					undefined,
					undefined,
					undefined,
					maxFeeMsat
				)!.totalFeeMsat;
			expect(fee(1_500n)).to.equal(1_500n);
			expect(fee(1_499n)).to.equal(500n);
		});

		it('does not hold our own channel to a guess', () => {
			// The first hop needs nearly all of S-X: we know our own balance.
			const g = new NetworkGraph();
			addChannel(g, S, X, 200, 0, 100_000_001n);
			addChannel(g, X, D, 201, 0, 100_000_000_000n);
			addChannel(g, S, Y, 202, 0, 100_000_000_000n);
			addChannel(g, Y, D, 203, 500, 100_000_000_000n);
			const found = findRoute(
				g,
				S,
				D,
				AMOUNT,
				40,
				20,
				undefined,
				new MissionControl()
			);
			expect(via(found)).to.equal(X.toString('hex'));
		});

		it('weighs a part with what earlier parts put on the channel', () => {
			// Two parts of about 60M. The free X-D channel is likely to carry one
			// of them but not both: the second adds about 126 sat of penalty to
			// the 25 of the first, so a twin is worth 100 sat but not 140.
			const lastScids = (twinFeeMsat: number, mc?: MissionControl): number => {
				const g = new NetworkGraph();
				addChannel(g, S, X, 300, 0, 61_000_000n);
				addChannel(g, S, X, 301, 0, 61_000_000n);
				addChannel(g, X, D, 302, 0, 125_000_000n);
				addChannel(g, X, D, 303, twinFeeMsat, 10_000_000_000n);
				const { parts } = findMultiPathRoute(
					g,
					S,
					D,
					120_000_000n,
					40,
					4,
					20,
					mc
				)!;
				return new Set(
					parts.map(({ hops }) =>
						hops[hops.length - 1].shortChannelId.toString('hex')
					)
				).size;
			};
			expect(lastScids(100_000)).to.equal(1);
			expect(lastScids(100_000, new MissionControl())).to.equal(2);
			expect(lastScids(140_000, new MissionControl())).to.equal(1);
		});

		it('leaves the unscored search as it was', () => {
			const mc = new MissionControl();
			mc.recordRefused(scidXD, 0, 1n);
			mc.recordRefused(scidYD, 0, 1n);
			expect(route()!.totalFeeMsat).to.equal(0n);
			expect(route(mc)).to.not.equal(null);
		});
	});

	describe('what a node learns from its payments', () => {
		const CHANNEL_ID = Buffer.alloc(32, 7);
		const AMOUNT = 1_000_000n;
		// Ascending ids, so every hop is direction 0.
		const PATH = [1, 2, 3, 4].map(makeNodeId);
		const SCIDS = [500, 501, 502, 503].map(makeScid);
		let node: LightningNode;
		let mc: MissionControl;
		let hashHex: string;
		let paymentHash: Buffer;
		let sharedSecrets: Buffer[];

		const makeRoute = (scids: Buffer[] = SCIDS): IRoute => ({
			hops: PATH.slice(0, scids.length).map((pubkey, i) => ({
				pubkey,
				shortChannelId: scids[i],
				amountToForwardMsat: AMOUNT,
				outgoingCltvValue: 40,
				cltvExpiryDelta: 40,
				feeBaseMsat: 0,
				feeProportionalMillionths: 0
			})),
			totalAmountMsat: AMOUNT,
			totalCltvDelta: 40,
			totalFeeMsat: 0n
		});
		const chance = (scid: Buffer, direction = 0): number =>
			mc.getCarryProbability(
				scid.toString('hex'),
				direction,
				AMOUNT,
				2n * AMOUNT
			);
		const UNSEEN = 0.5;

		beforeEach(() => {
			node = new LightningNode({
				nodePrivateKey: crypto.randomBytes(32),
				channelBasepoints: {
					fundingPubkey: crypto.randomBytes(33),
					revocationBasepoint: crypto.randomBytes(33),
					paymentBasepoint: crypto.randomBytes(33),
					delayedPaymentBasepoint: crypto.randomBytes(33),
					htlcBasepoint: crypto.randomBytes(33),
					firstPerCommitmentPoint: crypto.randomBytes(33)
				},
				perCommitmentSeed: crypto.randomBytes(32),
				localFeatures: FeatureFlags.empty()
			});
			node.on('node:error', () => {});
			// eslint-disable-next-line @typescript-eslint/no-explicit-any
			mc = (node as any).missionControl;
			paymentHash = crypto.randomBytes(32);
			hashHex = paymentHash.toString('hex');
			sharedSecrets = PATH.map(() => crypto.randomBytes(32));
			// eslint-disable-next-line @typescript-eslint/no-explicit-any
			(node as any).payments.set(hashHex, {
				paymentHash,
				amountMsat: 5n * AMOUNT,
				status: PaymentStatus.PENDING,
				direction: PaymentDirection.OUTGOING,
				createdAt: now,
				sharedSecrets,
				route: makeRoute()
			});
		});

		afterEach(() => node.destroy());

		/** Fail the payment's HTLC with `code` from hop `origin`. */
		const fail = (origin: number, code: number): void => {
			let reason = createFailureMessage(sharedSecrets[origin], code);
			for (let i = origin - 1; i >= 0; i--) {
				reason = wrapFailureMessage(sharedSecrets[i], reason);
			}
			// eslint-disable-next-line @typescript-eslint/no-explicit-any
			const internals = node as any;
			internals.htlcPaymentMap.set(
				`${CHANNEL_ID.toString('hex')}:offered-1`,
				hashHex
			);
			internals.settleOwnPaymentFailure(CHANNEL_ID, 1n, reason);
			expect(internals.payments.get(hashHex).failureSourceIndex).to.equal(
				origin
			);
		};

		it('a refusal bounds the refusing hop and those before it', () => {
			fail(1, TEMPORARY_CHANNEL_FAILURE);
			expect(chance(SCIDS[0])).to.equal(UNSEEN); // our own channel
			expect(chance(SCIDS[1])).to.equal(1);
			expect(chance(SCIDS[2])).to.equal(0);
			expect(chance(SCIDS[2], 1)).to.equal(UNSEEN);
			expect(chance(SCIDS[3])).to.equal(UNSEEN); // never reached
			// The penalty is for what this HTLC asked, one way only.
			const refused = SCIDS[2].toString('hex');
			expect(mc.getPenalty(refused, AMOUNT / 2n, 0)).to.equal(50_000n);
			expect(mc.getPenalty(refused, AMOUNT, 1)).to.equal(0n);
		});

		it('another fault of the next channel is not a want of liquidity', () => {
			fail(1, UNKNOWN_NEXT_PEER);
			expect(chance(SCIDS[1])).to.equal(1);
			expect(chance(SCIDS[2])).to.equal(UNSEEN);
			expect(mc.getPenalty(SCIDS[2].toString('hex'), AMOUNT / 2n, 1)).to.equal(
				100_000n
			);
		});

		it('a refusal by the payee shows that every hop could carry it', () => {
			fail(3, INCORRECT_OR_UNKNOWN_PAYMENT_DETAILS);
			for (const scid of SCIDS.slice(1)) expect(chance(scid)).to.equal(1);
		});

		const settle = (): void => {
			// eslint-disable-next-line @typescript-eslint/no-explicit-any
			(node as any).reconcileOutgoingPreimage(
				paymentHash,
				crypto.randomBytes(32)
			);
		};

		it('a settled payment leaves its amount on the far side', () => {
			settle();
			for (const scid of SCIDS.slice(1)) {
				expect(chance(scid, 1)).to.equal(1);
			}
			expect(chance(SCIDS[0], 1)).to.equal(UNSEEN);
		});

		it('every part of a settled payment counts, but not a failed one', () => {
			const parts = [600, 610, 620].map((block, i) => ({
				route: makeRoute([makeScid(block), makeScid(block + 1)]),
				channelId: CHANNEL_ID,
				htlcId: BigInt(i),
				amountMsat: AMOUNT,
				status: i === 2 ? PaymentStatus.FAILED : PaymentStatus.PENDING
			}));
			// eslint-disable-next-line @typescript-eslint/no-explicit-any
			(node as any).outboundMppPayments.set(hashHex, {
				paymentHash,
				totalMsat: 3n * AMOUNT,
				createdAt: now,
				parts
			});
			settle();
			expect(chance(makeScid(601), 1)).to.equal(1);
			expect(chance(makeScid(611), 1)).to.equal(1);
			expect(chance(makeScid(621), 1)).to.equal(UNSEEN);
		});

		it('hops inside a blinded path are left out', () => {
			// eslint-disable-next-line @typescript-eslint/no-explicit-any
			(node as any).payments.get(hashHex).route = makeRoute([
				SCIDS[0],
				SCIDS[1],
				Buffer.alloc(8),
				Buffer.alloc(8)
			]);
			settle();
			expect(chance(SCIDS[1], 1)).to.equal(1);
			expect(chance(Buffer.alloc(8), 1)).to.equal(UNSEEN);
		});
	});
});
