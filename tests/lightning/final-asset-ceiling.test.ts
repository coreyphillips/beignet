/**
 * Under mainnet's rules, what the wallet's coins pay for the way out of one
 * asset channel has an end: 265,000 sats, all its claims together, 15,000 of
 * them for each of the 16 payments that a commitment holds at most. So each can
 * be claimed for 15,000 sats, whatever became of it: the peer can have paid the
 * units of a payment that this side failed again since, and they are this
 * side's when it publishes a commitment that it revoked. Past the sum a claim
 * still goes, at 1 sat/vB, and takes nothing from the part of another.
 */
import { expect } from 'chai';
import { Transaction } from 'bitcoinjs-lib';
import {
	carrierSat,
	outputOfValue,
	PERMISSIVE
} from './helpers/asset-payments-chain';
import {
	coinsPaid,
	crowdWorld,
	keepRules,
	offer,
	outputsOf,
	statesOf,
	sumOf
} from './helpers/asset-payments-crowd';
import {
	claimFee,
	raiseWorld,
	stall,
	type IRaiseWorld
} from './helpers/asset-payments-raise';
import { withPaymentsSwitch } from './helpers/asset-payments-round';
import { expiryOf, outpointOf, pay } from './helpers/asset-payments-sponsor';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import { scratch } from './helpers/channel-type-pairs';
import { curveOnce } from './helpers/curve-once';

const CEILING = 265_000;
const CLAIM_CAP = 25_000;
const PAYMENT_CAP = 15_000;

describe("Mainnet's rules: the ceiling of what an asset channel's end costs", function () {
	this.timeout(240_000);
	withAssetOpens();
	const s = scratch('final-asset-ceiling-');
	let world: IRaiseWorld | undefined;
	afterEach(() => {
		world?.close();
		world = undefined;
		s.release();
	});

	/** Side `i`'s deadline rate at the server's `estimate`, both in sat/vB. */
	const estimate = (c: IRaiseWorld, i: 0 | 1, satPerVbyte: number): void => {
		c.rate[i] = Math.max(10, Math.ceil(1.5 * satPerVbyte));
	};
	/** The outputs of `parent` that side `i` claimed, in the order in which it did. */
	const claimed = (c: IRaiseWorld, i: 0 | 1, parent: Transaction): number[] => [
		...new Set(
			c
				.published(i)
				.map(({ ins }) => ins[0])
				.filter(({ hash }) => hash.equals(parent.getHash()))
				.map(({ index }) => index)
		)
	];
	/** The peer's transaction that takes output `index` of `parent`, once its time has come. */
	const secondLevelOf = (
		c: IRaiseWorld,
		parent: Transaction,
		index: number
	): Transaction => {
		const { txid } = outpointOf(parent, index);
		const { secondLevel } = c.host[c.R].contexts.find(
			({ outpoint }) => outpoint === `${txid}:${index}`
		)!;
		const tx = Transaction.fromHex(secondLevel!);
		tx.addInput(c.fund(c.S, 10_000).getHash(), 0, 0xffffffff);
		tx.setWitness(0, [
			Buffer.alloc(64),
			Buffer.alloc(64),
			Buffer.of(0x51),
			Buffer.alloc(33, 0xc0)
		]);
		tx.setWitness(1, [Buffer.alloc(72), Buffer.alloc(33, 2)]);
		return tx;
	};

	for (const [satPerVbyte, each] of [
		[1, 2_100],
		[20, 6_300],
		[300, PAYMENT_CAP]
	])
		for (const own of [0, 8])
			it(`claims each of ${
				8 + own
			} payments of a revoked commitment with the estimate at ${satPerVbyte} sat/vB, though all had failed and this side was paid again`, () =>
				withPaymentsSwitch(() =>
					curveOnce(async () => {
						const c = (world = await crowdWorld(s, {
							R: Array<number>(30).fill(40_000)
						}));
						const { R, S } = c;
						const [peer, node] = [c.w.sender.node, c.w.receiver.node];
						keepRules(c, R);
						const failed = Array.from({ length: 8 }, () =>
							offer(c, S, 1_000, 1_000n)
						);
						const offered = Array.from({ length: own }, (_, n) =>
							offer(c, R, 1_200 + n, BigInt(n + 1))
						);
						await c.w.settle();
						const full = [...statesOf(c, R).values()].at(-1)!;
						expect(full.htlcs.length).to.equal(8 + own);
						for (const { paymentHash } of failed)
							expect(node.cancelHoldInvoice(paymentHash)).to.not.equal(null);
						for (const { paymentHash } of offered)
							expect(peer.cancelHoldInvoice(paymentHash)).to.not.equal(null);
						await c.w.settle();
						const again = offer(c, S, 2_000, 8_000n);
						await c.w.settle();
						expect(node.settleHeldHtlc(again.paymentHash)).to.equal(true);
						await c.w.settle();

						estimate(c, R, satPerVbyte);
						const old = Transaction.fromHex(full.members[0].remoteCommitment);
						const ours = Array.from({ length: own }, (_, n) =>
							outputOfValue(old, 1_199 + own - n)
						);
						const all = [...ours, ...outputsOf(old, 1_000)];
						expect(all.length).to.equal(8 + own);
						const h = await c.mine(old, PERMISSIVE);
						const first = coinsPaid(c, R, old);
						expect(
							claimed(c, R, old).filter((n) => all.includes(n)),
							"this side's first, more units before fewer"
						).to.deep.equal(all);
						for (const n of all)
							expect(first[n], `output ${n}`).to.be.within(
								each - 300,
								each === PAYMENT_CAP ? CLAIM_CAP : each
							);
						expect(sumOf(all.map((n) => first[n]))).to.equal(sumOf(first));
						expect(sumOf(first)).to.be.at.most(
							CLAIM_CAP + (8 + own) * PAYMENT_CAP
						);

						await c.restart(R);
						expect(coinsPaid(c, R, old), 'after a start').to.deep.equal(first);
						await c.advanceTo(h + 9);
						expect(coinsPaid(c, R, old), 'later').to.deep.equal(first);
						// The chain of a node that starts again knows no mempool, so the
						// coins of the claims that wait there read as gone.
						expect(
							c.w.nodeErrors[R].filter(
								(e) => !e.includes("no longer the wallet's")
							)
						).to.deep.equal([]);
					})
				));

	it('claims each of the 83 payments of a channel from before the rules, what is past the sum at 1 sat/vB', () =>
		withPaymentsSwitch(() =>
			curveOnce(async () => {
				const c = (world = await crowdWorld(s, {
					R: Array<number>(95).fill(40_000)
				}));
				const { R, S } = c;
				const node = c.w.receiver.node;
				// These are worth the most, and are the first outputs.
				const crowd = Array.from({ length: 75 }, () =>
					offer(c, S, 1_000, 1_000n)
				);
				const taken = Array.from({ length: 8 }, (_, n) =>
					offer(c, S, 1_001 + n, BigInt(n + 1))
				);
				await c.w.settle();
				offer(c, R, 1_200, 100n);
				await c.w.settle();
				const full = [...statesOf(c, R).values()].at(-1)!;
				expect(full.htlcs.length).to.equal(84);
				for (const { paymentHash } of crowd.slice(0, 5))
					expect(node.cancelHoldInvoice(paymentHash)).to.not.equal(null);
				for (const { paymentHash } of taken)
					expect(node.settleHeldHtlc(paymentHash)).to.equal(true);
				await c.w.settle();

				keepRules(c, R);
				estimate(c, R, 300);
				const old = Transaction.fromHex(full.members[0].remoteCommitment);
				const others = outputsOf(old, 1_000);
				// This side's offer has the most units of the rest.
				const ours = [1_200, 1_008, 1_007, 1_006, 1_005]
					.concat([1_004, 1_003, 1_002, 1_001])
					.map((sats) => outputOfValue(old, sats));
				expect(Math.max(...others)).to.be.below(Math.min(...ours));
				await c.mine(old, PERMISSIVE);
				const paid = coinsPaid(c, R, old);
				const inTurn = claimed(c, R, old).filter(
					(n) => ours.includes(n) || others.includes(n)
				);
				expect(inTurn.length).to.equal(84);
				expect(inTurn.slice(0, 9)).to.deep.equal(ours);
				const [parts, past] = [inTurn.slice(0, 16), inTurn.slice(16)];
				for (const n of parts)
					expect(paid[n]).to.be.within(PAYMENT_CAP - 300, CLAIM_CAP);
				expect(sumOf(parts.map((n) => paid[n]))).to.be.at.most(CEILING);
				for (const n of past) expect(paid[n]).to.be.within(200, 300);
				await c.restart(R);
				expect(coinsPaid(c, R, old), 'after a start').to.deep.equal(paid);
			})
		));

	for (const [count, satPerVbyte, least, most] of [
		[8, 20, 8_400, 8_600],
		[5, 300, PAYMENT_CAP - 300, CLAIM_CAP]
	])
		it(`counts nothing of the claims on the peer's commitment once this side's own is in its place, ${count} payments at ${satPerVbyte} sat/vB`, () =>
			withPaymentsSwitch(() =>
				curveOnce(async () => {
					const c = (world = await crowdWorld(s, {
						R: Array<number>(45).fill(200_000)
					}));
					const { R, S } = c;
					keepRules(c, R);
					const all = Array.from({ length: count }, (_, n) =>
						offer(c, S, 1_000 + n, BigInt(40 - n))
					);
					await c.w.settle();
					estimate(c, R, satPerVbyte);
					c.refuseFulfils(R);
					for (const { paymentHash } of all)
						expect(c.w.receiver.node.settleHeldHtlc(paymentHash)).to.equal(
							true
						);
					await c.w.settle();
					const [theirs, own] = [c.exit(S), c.exit(R)];
					const claims = (parent: Transaction): number[] => {
						const paid = coinsPaid(c, R, parent);
						return all.map(
							(_, n) => paid[outputOfValue(parent, 1_000 + n)] ?? 0
						);
					};
					await c.mine(theirs);
					expect(Math.min(...claims(theirs)), 'on the first').to.be.above(
						7_000
					);
					// Another block takes the place of the one that had it.
					const { confirmed, chains } = c.book;
					confirmed.splice(
						confirmed.findIndex(({ tx }) => tx.getId() === theirs.getId())
					);
					chains.clear();
					await c.restart(R);
					await c.mine(own);
					for (const paid of claims(own))
						expect(paid).to.be.within(least, most);
				})
			));

	describe('with 8 payments each way, on the commitment of this side', () => {
		/**
		 * It is in a block at an estimate of `satPerVbyte`. This side has settled
		 * what it takes, and what it sent ends at `E`, `cltvDelta` blocks on.
		 */
		const inBlock = async ({
			cltvDelta,
			satPerVbyte = 300
		}: { cltvDelta?: number; satPerVbyte?: number } = {}): Promise<{
			h: number;
			E: number;
			/** The outputs of the payments that this side sent, and of those it takes. */
			sent: number[];
			taken: number[];
			/** What the claims of `outputs` pay, and what those of the claims' own outputs do. */
			paid: (outputs: number[]) => number[];
			paidAfter: (outputs: number[]) => number[];
		}> => {
			const c = (world = await crowdWorld(s, {
				S: Array<number>(60).fill(60_000)
			}));
			const { R, S } = c;
			keepRules(c, S);
			for (let n = 0; n < 8; n++) offer(c, S, 1_000 + n, 5n, cltvDelta);
			const received = Array.from({ length: 8 }, (_, n) =>
				offer(c, R, 1_100 + n, 5n)
			);
			await c.w.settle();
			c.refuseFulfils(S);
			for (const { paymentHash } of received)
				expect(c.w.sender.node.settleHeldHtlc(paymentHash)).to.equal(true);
			await c.w.settle();
			estimate(c, S, satPerVbyte);
			(
				c.node(S) as unknown as { liveFeeRatePerVbyte: () => number }
			).liveFeeRatePerVbyte = (): number => satPerVbyte;
			const E = expiryOf(c, 0);
			const parent = c.exit(S);
			const from = (sats: number): number[] =>
				Array.from({ length: 8 }, (_, n) => outputOfValue(parent, sats + n));
			return {
				h: await c.mine(parent),
				E,
				sent: from(1_000),
				taken: from(1_100),
				paid: (outputs) => {
					const all = coinsPaid(c, S, parent);
					return outputs.map((n) => all[n] ?? 0);
				},
				paidAfter: (outputs) =>
					outputs.map((n) =>
						sumOf(coinsPaid(c, S, c.spends(S, outpointOf(parent, n)).at(-1)!))
					)
			};
		};

		it('goes on past the sum at 1 sat/vB with what their claims made', () =>
			withPaymentsSwitch(() =>
				curveOnce(async () => {
					const { E, sent, taken, paid, paidAfter } = await inBlock();
					for (const blocks of [1, 2, 150]) await world!.advanceTo(E + blocks);
					const all = [...sent, ...taken];
					expect(sumOf(paid(all))).to.be.within(CEILING - 1_000, CEILING);
					for (const fee of paidAfter(all)) expect(fee).to.be.within(200, 300);
				})
			));

		it('counts what the claims made with them, to the same sum', () =>
			withPaymentsSwitch(() =>
				curveOnce(async () => {
					const { E, sent, taken, paid, paidAfter } = await inBlock({
						satPerVbyte: 30
					});
					for (const blocks of [1, 2, 150]) await world!.advanceTo(E + blocks);
					const all = [...sent, ...taken];
					expect(sumOf(paid(all)) + sumOf(paidAfter(all))).to.be.within(
						CEILING - 5_000,
						CEILING
					);
				})
			));

		it('keeps the parts of those that end only after the claims of the others have paid out', () =>
			withPaymentsSwitch(() =>
				curveOnce(async () => {
					const { h, E, sent, taken, paid, paidAfter } = await inBlock({
						cltvDelta: 500
					});
					expect(E).to.be.above(h + 150);
					for (const blocks of [1, 150]) await world!.advanceTo(h + blocks);
					for (const fee of paidAfter(taken))
						expect(fee).to.be.within(200, 300);
					await world!.advanceTo(E + 1);
					for (const fee of paid(sent))
						expect(fee).to.be.within(PAYMENT_CAP - 300, CLAIM_CAP);
					expect(sumOf(paid([...sent, ...taken]))).to.be.within(
						CEILING - 1_000,
						CEILING
					);
				})
			));
	});

	it('counts each payment of a revoked commitment once, though the peer moves two of them on', () =>
		withPaymentsSwitch(async () => {
			const c = (world = await raiseWorld(s, {
				generation: 6,
				coins: { R: Array<number>(8).fill(90_000) }
			}));
			const { R } = c;
			const held: Buffer[] = [];
			for (const n of [0, 1, 2]) held.push((await pay(c, n, true)).hash);
			const E = expiryOf(c, 0);
			const full = [...statesOf(c, R).values()].at(-1)!;
			for (const hash of held)
				expect(c.w.receiver.node.settleHeldHtlc(hash)).to.equal(true);
			await c.w.settle();
			keepRules(c, R);
			estimate(c, R, 300);
			const old = Transaction.fromHex(full.members[0].remoteCommitment);
			await c.mine(old, PERMISSIVE);
			const first = coinsPaid(c, R, old);
			expect(sumOf(first)).to.be.within(69_700, 70_000);
			// Two had the most that a claim can have, and have it again.
			const moved = [0, 1, 2]
				.map((n) => outputOfValue(old, carrierSat(n)))
				.filter((at) => (first[at] ?? 0) > CLAIM_CAP - 300);
			expect(moved.length).to.equal(2);
			const next = moved.map((at) => secondLevelOf(c, old, at));
			await stall(c, E, { skip: true });
			let h = 0;
			for (const tx of next) {
				// A block takes all that waits, and R sends its claims again.
				for (const at of moved)
					for (const claim of c.spends(R, outpointOf(old, at)))
						c.drop(R, claim.getId());
				h = await c.mine(tx, PERMISSIVE);
			}
			await c.advanceTo(h + 1);
			for (const tx of next) {
				const [again] = c.spends(R, outpointOf(tx, 0));
				expect(claimFee(c, R, again)).to.be.within(CLAIM_CAP - 300, CLAIM_CAP);
			}
		}));

	it('is shared by 17 payments of this side by their units, on the commitment in force', () =>
		withPaymentsSwitch(() =>
			curveOnce(async () => {
				const c = (world = await crowdWorld(s, {
					S: Array<number>(20).fill(40_000)
				}));
				const { R, S } = c;
				for (let n = 0; n < 17; n++) offer(c, S, 1_000 + n, BigInt(n + 1));
				await c.w.settle();
				keepRules(c, S);
				estimate(c, S, 300);
				const parent = c.exit(R);
				await c.mine(parent);
				await c.advanceTo(expiryOf(c, 0) + 1);
				const paid = coinsPaid(c, S, parent);
				const byUnits = Array.from(
					{ length: 17 },
					(_, n) => paid[outputOfValue(parent, 1_016 - n)] ?? 0
				);
				expect(sumOf(byUnits.slice(0, 16))).to.be.within(
					CEILING - 1_000,
					CEILING
				);
				expect(Math.min(...byUnits.slice(0, 16))).to.be.within(
					PAYMENT_CAP - 300,
					PAYMENT_CAP
				);
				expect(byUnits[0]).to.equal(Math.max(...byUnits));
				// It is still this side's, so it goes at the least that a relay takes.
				expect(byUnits[16]).to.be.within(200, 300);
			})
		));

	it('has a part left for a payment that is taken after the close', () =>
		withPaymentsSwitch(() =>
			curveOnce(async () => {
				// A node settles only what its coins could claim at the rate of the day.
				const c = (world = await crowdWorld(s, {
					R: Array<number>(45).fill(200_000)
				}));
				const { R, S } = c;
				const node = c.w.receiver.node;
				const all = Array.from({ length: 20 }, (_, n) =>
					offer(c, S, 1_000 + n, BigInt(40 - n))
				);
				await c.w.settle();
				keepRules(c, R);
				estimate(c, R, 300);
				c.refuseFulfils(R);
				const take = async (from: number, to: number): Promise<void> => {
					for (const { paymentHash } of all.slice(from, to))
						expect(node.settleHeldHtlc(paymentHash)).to.equal(true);
					await c.w.settle();
				};
				await take(0, 3);
				const parent = c.exit(R);
				const h = await c.mine(parent);
				const paid = (n: number): number =>
					coinsPaid(c, R, parent)[outputOfValue(parent, 1_000 + n)] ?? 0;
				const early = [0, 1, 2].map(paid);
				expect(Math.min(...early)).to.be.at.least(PAYMENT_CAP);
				expect(sumOf(early)).to.be.at.most(CLAIM_CAP + 3 * PAYMENT_CAP);
				await take(3, 16);
				await c.advanceTo(h + 2);
				for (let n = 3; n < 16; n++)
					expect(paid(n), `payment ${n}`).to.be.within(
						PAYMENT_CAP - 300,
						PAYMENT_CAP
					);
				expect(sumOf(coinsPaid(c, R, parent))).to.be.at.most(CEILING);
			})
		));
});
