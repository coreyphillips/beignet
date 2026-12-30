/**
 * The room that the opener of a plain final channel keeps under mainnet's
 * rules. It pays the commitment's fee, so it holds back enough of its own
 * balance to raise the feerate later, and it raises it only as far as every
 * payment that the other side could add at that moment leaves room for.
 */
import { expect } from 'chai';
import { scratch, type Scratch } from './helpers/channel-type-pairs';
import { fundEraSplice, ERA_SPLICE_OUT } from './helpers/conversion-lock';
import { conversionInit } from './helpers/conversion-managers';
import { settleLong } from './helpers/conversion-two-exits';
import {
	CAPACITY,
	commitmentCost,
	expectAgreed,
	feerateOf,
	offer,
	ratedPair,
	RESERVE,
	rowOf,
	setRate,
	type IRatedPair
} from './helpers/final-rates';

const NONE = { opener: false, acceptor: false };
const DUST = 354_000n;
/** The most a splice can take out of `balance`: `kept` stays, and the reserve of the smaller channel. */
const mostOut = (balance: number, kept: number): number => {
	let out = balance;
	while (
		balance - out - kept <
		Math.max(546, Math.floor((CAPACITY - out) / 100))
	)
		out--;
	return out;
};

describe('The room of the opener of a plain final channel', function () {
	this.timeout(120_000);
	let s: Scratch;
	before((): void => {
		conversionInit();
	});
	beforeEach((): void => {
		s = scratch('final-room-');
	});
	afterEach((): void => s.release());

	const status = (
		p: IRatedPair,
		i: 0 | 1 = p.opener
	): NonNullable<
		ReturnType<IRatedPair['stores'][0]['loadFinalUpdateStatus']>
	> => p.stores[i].loadFinalUpdateStatus(p.id)!;
	const highest = (p: IRatedPair): number =>
		feerateOf(p, p.opener)!.highestFeeratePerKw!;

	describe('for a higher rate', () => {
		// The peer has 6 payments left to add: 2,000 weight units with them.
		const SLOTS = { maxAcceptedHtlcs: 6 };
		const least = (rate: number): number => RESERVE + commitmentCost(rate, 6);

		for (const rate of [1000, 2500])
			it(`to ${rate}: one sat less is not enough, and 6 payments that cross it are paid for`, async () => {
				const short = await ratedPair(s, {
					openerSats: least(rate) - 1,
					terms: SLOTS
				});
				expect(highest(short)).to.equal(rate - 1);
				const from = short.link.sent.length;
				const refused = setRate(short, rate);
				expect(refused).to.include({ ok: false });
				expect(refused.error).to.match(
					new RegExp(`${rate - 1} sat/kw`),
					'names the most it can be'
				);
				await short.settle();
				expect(short.link.sent.length, 'nothing is sent').to.equal(from);
				expectAgreed(short, 253);

				const p = await ratedPair(s, { openerSats: least(rate), terms: SLOTS });
				expect(highest(p)).to.equal(rate);
				expect(setRate(p, rate)).to.include({ ok: true });
				const paid = Array.from({ length: 6 }, () => offer(p, p.acceptor));
				expect(paid.map((o) => o.error)).to.deep.equal(
					Array(6).fill(undefined)
				);
				await p.settle();
				expectAgreed(p, rate, 6);
				for (const { id, preimage } of paid) {
					expect(
						p.managers[p.opener].fulfillHtlc(p.channelId, id, preimage)
					).to.include({ ok: true });
					await p.settle();
				}
				expectAgreed(p, rate);
			});

		it('one above it, sent without the rules, is paid out of the reserve', async () => {
			const p = await ratedPair(s, {
				openerSats: least(1000),
				terms: SLOTS,
				rules: NONE
			});
			expect(setRate(p, 1001)).to.include({ ok: true });
			for (let n = 0; n < 6; n++) offer(p, p.acceptor);
			await p.settle();
			expectAgreed(p, 1001, 6);
			expect(least(1000) - commitmentCost(1001, 6)).to.equal(RESERVE - 2);
			expect(rowOf(p, p.opener).localBalanceMsat).to.equal(
				BigInt(least(1000)) * 1000n
			);
		});

		it('counts what the peer can still add: its free slots, or what its own balance can fill', async () => {
			// 354 sats fill one slot. The acceptor's reserve is its own.
			for (const [acceptorSats, slots, more] of [
				[RESERVE + 353, 83, 0],
				[RESERVE + 354, 83, 1],
				[RESERVE + 3 * 354, 83, 3],
				[RESERVE + 100 * 354, 83, 83],
				[RESERVE + 100 * 354, 6, 6]
			]) {
				const p = await ratedPair(s, {
					openerSats: CAPACITY - acceptorSats,
					terms: { maxAcceptedHtlcs: slots }
				});
				const rate = highest(p);
				const room = CAPACITY - acceptorSats - RESERVE;
				expect(commitmentCost(rate, more), `${more} more`).to.be.at.most(room);
				expect(commitmentCost(rate + 1, more)).to.be.above(room);
			}
		});

		it('counts an open payment of the dust limit, and none below it', async () => {
			const p = await ratedPair(s, { openerSats: 10_000, terms: SLOTS });
			const room = (paidSats: number): number => 10_000 - paidSats - RESERVE;
			expect(offer(p, p.opener, DUST - 1n).error).to.equal(undefined);
			await p.settle();
			// 353.999 sats are gone, and the peer can still add 6.
			expect(commitmentCost(highest(p), 6)).to.be.at.most(room(354));
			expect(commitmentCost(highest(p) + 1, 6)).to.be.above(room(354));
			expect(offer(p, p.opener, DUST).error).to.equal(undefined);
			await p.settle();
			expect(commitmentCost(highest(p), 7)).to.be.at.most(room(708));
			expect(commitmentCost(highest(p) + 1, 7)).to.be.above(room(708));
		});

		it('an opener with its reserve and nothing over it stays at its rate, and can still lower one', async () => {
			for (const over of [0, 1]) {
				const p = await ratedPair(s, {
					openerSats: RESERVE + commitmentCost(253) + over
				});
				expect(highest(p)).to.be.below(253);
				expect(setRate(p, 317)).to.include({ ok: false });
				expect(setRate(p, 254)).to.include({ ok: false });
				await p.settle();
				expectAgreed(p, 253);
			}
			// It had the room to rise, and paid out what was over it.
			const p = await ratedPair(s, { openerSats: 7000, terms: SLOTS });
			expect(setRate(p, 2000)).to.include({ ok: true });
			await p.settle();
			for (let msat; (msat = status(p).spendableOutboundMsat) > 0n; ) {
				const { id, preimage, error } = offer(p, p.opener, msat);
				expect(error).to.equal(undefined);
				await p.settle();
				p.managers[p.acceptor].fulfillHtlc(p.channelId, id, preimage);
				await p.settle();
			}
			expect(highest(p)).to.be.below(2000);
			expect(setRate(p, 2001)).to.include({ ok: false });
			expect(setRate(p, 500)).to.include({ ok: true });
			await p.settle();
			expectAgreed(p, 500);
		});

		/**
		 * The acceptor has the update that is under way, and the opener has not
		 * heard so: the acceptor offers `n` payments, and the opener's ledger
		 * would let the rate go to 2500.
		 */
		const refusedMeanwhile = async (
			p: IRatedPair,
			n: number,
			open: number
		): Promise<void> => {
			for (let i = 0; i < n; i++)
				expect(offer(p, p.acceptor, DUST).error).to.equal(undefined);
			const refused = setRate(p, 2500);
			expect(refused).to.include({ ok: false });
			expect(refused.error).to.match(/under way/);
			p.link.clearRules();
			p.link.release();
			await settleLong(p);
			expectAgreed(p, 253, open);
		};

		it('is refused while a fall of ours is under way: the acceptor may fill the room of the lower rate', async () => {
			const p = await ratedPair(s, { openerSats: 45_000 });
			expect(setRate(p, 2500)).to.include({ ok: true });
			await p.settle();
			const most = status(p).spendableOutboundMsat;
			const { id, preimage, error } = offer(p, p.opener, most);
			expect(error).to.equal(undefined);
			await p.settle();
			p.managers[p.acceptor].fulfillHtlc(p.channelId, id, preimage);
			await settleLong(p);
			p.link.hold((m): boolean => m.from === p.acceptor);
			expect(setRate(p, 253)).to.include({ ok: true });
			await p.settle();
			await refusedMeanwhile(p, 3, 3);
		});

		it('is refused while the acceptor takes a payment of ours: it can spend that before we know', async () => {
			// The acceptor has its reserve and nothing over it.
			const p = await ratedPair(s, { openerSats: CAPACITY - RESERVE });
			const { id, preimage } = offer(p, p.opener, 100_000_000n);
			await p.settle();
			offer(p, p.opener, 25_000_000n);
			await p.settle();
			// The last message of its round is on the way.
			let last = false;
			p.link.hold(
				(m): boolean =>
					m.from === p.acceptor && (last ||= m.name === 'REVOKE_AND_ACK')
			);
			p.managers[p.acceptor].fulfillHtlc(p.channelId, id, preimage);
			await p.settle();
			await refusedMeanwhile(p, 40, 41);
		});
	});

	describe('of what it can send', () => {
		for (const [rate, kept, before] of [
			[253, 1323, 948],
			[1250, 3940, 2085],
			[2500, 3940, 3510]
		])
			it(`at ${rate} is ${kept} sats over its reserve, ${before} without the rules, for a payment and for a splice out`, async () => {
				for (const [rules, keeps] of [
					[undefined, kept],
					[NONE, before]
				] as const) {
					const p = await ratedPair(s, { rules });
					if (rate !== 253) {
						expect(setRate(p, rate)).to.include({ ok: true });
						await p.settle();
					}
					const most = BigInt(90_000 - RESERVE - keeps) * 1000n;
					expect(rowOf(p, p.opener).spendableOutboundMsat).to.equal(most);
					// The acceptor pays no fee, so it keeps no room.
					expect(rowOf(p, p.acceptor).spendableOutboundMsat).to.equal(
						49_000_000n
					);
					expect(Number(status(p, p.acceptor).spendableSpliceOutSats)).to.equal(
						mostOut(50_000, 0)
					);
					expect(Number(status(p).spendableSpliceOutSats)).to.equal(
						mostOut(90_000, rules ? commitmentCost(rate) : kept)
					);
					// All of it goes, and a msat more does not.
					const over = offer(p, p.opener, most + 1n);
					expect(over.error).to.match(/channel reserve/);
					expect(offer(p, p.opener, most).error).to.equal(undefined);
					await p.settle();
					expectAgreed(p, rate, 1);
				}
			});

		it('leaves the opener able to raise the rate and to take payments after it sent its most', async () => {
			const p = await ratedPair(s, { terms: { maxAcceptedHtlcs: 1 } });
			const { error, id, preimage } = offer(
				p,
				p.opener,
				status(p).spendableOutboundMsat
			);
			expect(error).to.equal(undefined);
			await p.settle();
			expect(highest(p)).to.be.at.least(506);
			expect(setRate(p, 506)).to.include({ ok: true });
			await p.settle();
			expectAgreed(p, 506, 1);
			const theirs = offer(p, p.acceptor, DUST);
			expect(theirs.error).to.equal(undefined);
			await p.settle();
			expectAgreed(p, 506, 2);
			p.managers[p.acceptor].fulfillHtlc(p.channelId, id, preimage);
			p.managers[p.opener].fulfillHtlc(p.channelId, theirs.id, theirs.preimage);
			await settleLong(p);
			expectAgreed(p, 506);
		});

		it('covers 8 payments of the other side that cross it', async () => {
			const p = await ratedPair(s);
			expect(
				offer(p, p.opener, status(p).spendableOutboundMsat).error
			).to.equal(undefined);
			for (let n = 0; n < 8; n++)
				expect(offer(p, p.acceptor).error).to.equal(undefined);
			await p.settle();
			expectAgreed(p, 253, 9);
			// None out of the reserve: 0.47.11 and earlier would close by force.
			const balance = Number(status(p).localBalanceMsat) / 1000;
			expect(balance - commitmentCost(253, 9)).to.be.at.least(RESERVE);
			expect(balance - commitmentCost(253, 10)).to.be.below(RESERVE);
		});

		it('keeps one payment more for an amount below dust', async () => {
			// Room for a payment below dust, and none for one above it.
			const over = 200;
			const p = await ratedPair(s, {
				openerSats: RESERVE + commitmentCost(506, 1) + over
			});
			const most = BigInt(over) * 1000n;
			expect(rowOf(p, p.opener).spendableOutboundMsat).to.equal(most);
			expect(offer(p, p.opener, most + 1n).error).to.match(/channel reserve/);
			expect(offer(p, p.opener, most).error).to.equal(undefined);
			await p.settle();
			expectAgreed(p, 253, 1);
		});

		it('is asked of nobody else: an opener without the rules sends its most to an acceptor under them', async () => {
			const p = await ratedPair(s, {
				rules: { opener: false, acceptor: true }
			});
			expect(
				offer(p, p.opener, BigInt(90_000 - RESERVE - 948) * 1000n).error
			).to.equal(undefined);
			await p.settle();
			expectAgreed(p, 253, 1);
		});

		it('stays after a splice out of all it can take, so the other side can still pay', async () => {
			const p = await ratedPair(s);
			const out = Number(status(p).spendableSpliceOutSats);
			await fundEraSplice({ p }, 'all of it', {
				...ERA_SPLICE_OUT,
				localDelta: String(-out),
				outputs: [{ ...ERA_SPLICE_OUT.outputs[0], value: String(out - 500) }]
			});
			// A payment below dust still fits, as before the splice.
			expect(status(p).spendableOutboundMsat < DUST).to.equal(true);
			const { id, preimage, error } = offer(p, p.acceptor);
			expect(error).to.equal(undefined);
			await p.settle();
			expect(
				p.managers[p.opener].fulfillHtlc(p.channelId, id, preimage)
			).to.include({ ok: true });
			await p.settle();
			expect(rowOf(p, p.acceptor).localBalanceMsat).to.equal(49_000_000n);
			expect(p.errors).to.deep.equal([[], []]);
		});
	});
});
