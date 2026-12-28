/**
 * Payments of the two sides of a plain final channel that cross on the wire.
 * Its opener pays the commitment's fee for each of them, and neither side can
 * count the other's when it sends its own. The other side holds the opener to
 * its reserve without its own payments that are still under way, so their fee
 * comes out of that reserve, and both go through.
 */
import { expect } from 'chai';
import { sha256 } from '../../src/lightning/crypto/provider';
import { encodeUpdateAddHtlcMessage } from '../../src/lightning/message/channel-update';
import { MessageType } from '../../src/lightning/message/types';
import { scratch, type Scratch } from './helpers/channel-type-pairs';
import { ERA_SPLICE_OUT, fundEraSplice } from './helpers/conversion-lock';
import { conversionInit, PAIR_HEIGHT } from './helpers/conversion-managers';
import { settleLong } from './helpers/conversion-two-exits';
import {
	commitmentCost,
	expectAgreed,
	losePowerAt,
	offer,
	payBothWays,
	ratedPair,
	RESERVE,
	restartBoth,
	rowOf,
	setRate,
	type IRatedPair
} from './helpers/final-rates';

const NONE = { opener: false, acceptor: false };
const BOTH = { opener: true, acceptor: true };
const ORDERS = [
	['opener', 'acceptor'],
	['acceptor', 'opener']
] as const;

describe('Payments that cross on a plain final channel', function () {
	this.timeout(180_000);
	let s: Scratch;
	before((): void => {
		conversionInit();
	});
	beforeEach((): void => {
		s = scratch('final-crossing-');
	});
	afterEach((): void => s.release());

	const status = (
		p: IRatedPair,
		i: 0 | 1 = p.opener
	): NonNullable<
		ReturnType<IRatedPair['stores'][0]['loadFinalUpdateStatus']>
	> => p.stores[i].loadFinalUpdateStatus(p.id)!;
	/** What the opener has beyond its reserve and the fee, in sats: below 0 the reserve pays. */
	const over = (p: IRatedPair): number => {
		const { localBalanceMsat, feeratePerKw, htlcs } = status(p);
		return (
			Number(localBalanceMsat) / 1000 -
			RESERVE -
			commitmentCost(feeratePerKw, htlcs.length)
		);
	};

	interface ISent {
		to: 0 | 1;
		id: bigint;
		preimage: Buffer;
		error?: string;
	}
	/** The opener sends all it can and the acceptor `theirs` payments, before either reads the other's. */
	function cross(
		p: IRatedPair,
		theirs = 1,
		order: (typeof ORDERS)[number] = ORDERS[0]
	): ISent[] {
		const most = status(p).spendableOutboundMsat;
		expect(most > 0n).to.equal(true);
		return order.flatMap((from): ISent[] =>
			from === 'opener'
				? [{ to: p.acceptor, ...offer(p, p.opener, most) }]
				: Array.from({ length: theirs }, () => ({
						to: p.opener,
						...offer(p, p.acceptor)
				  }))
		);
	}
	/** Each payment is taken by the side it went to, all at once. */
	async function finish(p: IRatedPair, sent: ISent[]): Promise<void> {
		for (const { to, id, preimage } of sent)
			expect(p.managers[to].fulfillHtlc(p.channelId, id, preimage)).to.include({
				ok: true
			});
		await p.settle();
	}
	const closedByForce = (p: IRatedPair): boolean =>
		p.broadcasts.some((all): boolean => all.length > 0);

	for (const [rules, name] of [
		[NONE, 'without'],
		[BOTH, 'under']
	] as const)
		for (const order of ORDERS)
			it(`the opener sends all it can and the acceptor sends too, ${order[0]} first, ${name} the rules: both go through`, async () => {
				const p = await ratedPair(s, { rules });
				const most = status(p).spendableOutboundMsat;
				const sent = cross(p, 1, order);
				expect(sent.map((o) => o.error)).to.deep.equal([undefined, undefined]);
				await p.settle();
				expectAgreed(p, 253, 2);
				if (rules === NONE) expect(over(p)).to.be.below(0);
				await finish(p, sent);
				expectAgreed(p, 253);
				expect(rowOf(p, p.opener).localBalanceMsat).to.equal(
					90_000_000n - most + 1_000_000n
				);
				await payBothWays(p, 300_000n);
				expect(p.errors).to.deep.equal([[], []]);
			});

	// 172 weight units each, out of the reserve of 1,000 sats and the room of
	// an opener under the rules.
	for (const [rate, rules, covered] of [
		[253, NONE, 22],
		[253, BOTH, 31],
		[2500, NONE, 2],
		[2500, BOTH, 3]
	] as const)
		it(`at ${rate} sat/kw ${
			rules === BOTH ? 'under' : 'without'
		} the rules ${covered} payments cross it, and with one more the channel is closed by force`, async () => {
			for (const [n, closed] of [
				[covered, false],
				[covered + 1, true]
			] as const) {
				const p = await ratedPair(s, { rules });
				if (rate !== 253) {
					expect(setRate(p, rate)).to.include({ ok: true });
					await p.settle();
				}
				const sent = cross(p, n);
				expect(sent.some((o) => o.error)).to.equal(false);
				await settleLong(p);
				expect(closedByForce(p), `${n} payments`).to.equal(closed);
				if (closed) {
					expect(p.errors[p.acceptor].join()).to.match(
						/Opener cannot fund the additional HTLC commitment cost/
					);
					continue;
				}
				expectAgreed(p, rate, n + 1);
			}
		});

	it('an update that takes all the room of the opener meets two payments, and a third closes the channel by force', async () => {
		// At 2,000 sat/kw each costs 344 sats.
		for (const [n, closed] of [
			[2, false],
			[3, true]
		] as const) {
			const p = await ratedPair(s, {
				openerSats: RESERVE + commitmentCost(2000),
				rules: NONE
			});
			expect(setRate(p, 2000)).to.include({ ok: true });
			for (let i = 0; i < n; i++)
				expect(offer(p, p.acceptor).error).to.equal(undefined);
			await settleLong(p);
			expect(closedByForce(p), `${n} payments`).to.equal(closed);
			// Refused at the update already, not first at the signature.
			if (closed)
				expect(p.errors[p.acceptor].join()).to.match(
					/Commitment fee would spend the opener channel reserve/
				);
			else expectAgreed(p, 2000, n);
		}
	});

	describe('are not an excuse for an opener that knew better', () => {
		/** The opener's own ledger would refuse it, or has not heard of it. */
		const force = (p: IRatedPair, amountMsat: bigint, nth = 0n): void =>
			p.link.inject(
				p.opener,
				MessageType.UPDATE_ADD_HTLC,
				encodeUpdateAddHtlcMessage({
					channelId: p.channelId,
					id: status(p).nextLocalHtlcId + nth,
					amountMsat,
					paymentHash: sha256(Buffer.alloc(32, 0x77)),
					cltvExpiry: PAIR_HEIGHT + 200,
					onionRoutingPacket: Buffer.alloc(1366)
				})
			);
		const SPENDS = /HTLC would spend the channel reserve/;

		for (const rules of [NONE, BOTH])
			it(`with nothing on the way, ${
				rules === BOTH ? 'under' : 'without'
			} the rules`, async () => {
				for (const parts of [1n, 2n])
					for (const [more, closed] of [
						[0n, false],
						[1n, true]
					] as const) {
						const p = await ratedPair(s, { rules });
						const least = RESERVE + commitmentCost(253, Number(parts));
						for (let n = 1n; n < parts; n++) force(p, 1_000_000n, n - 1n);
						force(
							p,
							90_000_000n -
								BigInt(least) * 1000n -
								(parts - 1n) * 1_000_000n +
								more,
							parts - 1n
						);
						await p.settle();
						expect(closedByForce(p), `${parts} ${more}`).to.equal(closed);
						if (closed) expect(p.errors[p.acceptor].join()).to.match(SPENDS);
					}
			});

		it('with a payment of the acceptor that it has signed for', async () => {
			for (const signed of [false, true]) {
				const p = await ratedPair(s, { rules: NONE });
				const most = status(p).spendableOutboundMsat;
				if (!signed) p.link.hold({ from: p.opener, name: 'COMMITMENT_SIGNED' });
				expect(offer(p, p.acceptor).error).to.equal(undefined);
				await p.settle();
				expect(status(p).spendableOutboundMsat < most).to.equal(true);
				force(p, most);
				await p.settle();
				expect(closedByForce(p), String(signed)).to.equal(signed);
				if (signed) expect(p.errors[p.acceptor].join()).to.match(SPENDS);
			}
		});

		it('with an update to a rate that it cannot pay for what both have', async () => {
			for (const [openerSats, closed] of [
				[RESERVE + commitmentCost(2000, 1), false],
				[RESERVE + commitmentCost(2000, 1) - 1, true]
			] as const) {
				const p = await ratedPair(s, { openerSats, rules: NONE });
				expect(offer(p, p.acceptor).error).to.equal(undefined);
				await p.settle();
				const payload = Buffer.alloc(36);
				p.channelId.copy(payload);
				payload.writeUInt32BE(2000, 32);
				p.link.inject(p.opener, MessageType.UPDATE_FEE, payload);
				await p.settle();
				expect(closedByForce(p), String(openerSats)).to.equal(closed);
				if (closed)
					expect(p.errors[p.acceptor].join()).to.match(
						/Commitment fee would spend the opener channel reserve/
					);
			}
		});
	});

	// After a reconnect the opener sends an update again behind a revocation that
	// it gave later, so the acceptor cannot tell that the two had crossed.
	for (const again of ['payment', 'rate'] as const)
		for (const order of ORDERS)
			it(`are no reason to close when the opener's ${again} is sent again after a reconnect, ${order[0]} first`, async () => {
				const rate = again === 'rate' ? 2000 : 253;
				const p = await ratedPair(s, {
					rules: NONE,
					openerSats:
						5000 +
						RESERVE +
						commitmentCost(rate, 1) +
						(again === 'rate' ? 50 : 5000)
				});
				const sent: ISent[] = order.map((from) => ({
					to: p[from === 'opener' ? 'acceptor' : 'opener'],
					...offer(p, p[from], from === 'opener' ? 5_000_000n : 1_000_000n)
				}));
				// It waits for the round, and the opener knows of no payment to it.
				if (again === 'rate') expect(setRate(p, rate)).to.include({ ok: true });
				else
					sent.push({
						to: p.acceptor,
						...offer(p, p.opener, status(p).spendableOutboundMsat)
					});
				for (const { error } of sent) expect(error).to.equal(undefined);
				await p.link.flush(4);
				p.link.lose();
				p.disconnect();
				await p.reconnect();
				await p.settle();
				expect(p.errors).to.deep.equal([[], []]);
				expectAgreed(p, rate, sent.length);
				expect(over(p), 'paid out of the reserve').to.be.below(0);
				await finish(p, sent);
				expectAgreed(p, rate);
			});

	for (const role of ['opener', 'acceptor'] as const)
		for (const where of ['between the two files', 'after both'] as const)
			for (const order of ORDERS)
				it(`survive a stop of the ${role} at each of its writes, ${where}, ${order[0]} first`, async () => {
					const p = await ratedPair(s, { rules: NONE });
					let writes = 0;
					for (let lost = true; lost; ) {
						const power = losePowerAt(p, p[role], writes + 1, where);
						const before = status(p).spendableOutboundMsat;
						const sent = cross(p, 1, order);
						await p.settle();
						({ lost } = power);
						if (lost) writes++;
						p.crash(p[role], { reopen: true });
						await p.reconnect();
						await p.settle();
						const label = `write ${writes}`;
						// A side that lost its power first did not keep its own.
						const kept = sent.filter(({ to, id, error }) => {
							const held = status(p, to).htlcs.some(
								(h): boolean => h.offeredBy === 'peer' && h.id === id
							);
							if (!held)
								expect(error, label + ' was never taken').to.not.equal(
									undefined
								);
							return held;
						});
						expectAgreed(p, 253, kept.length, label);
						await finish(p, kept);
						// The acceptor gives it back for the next time.
						const back = offer(
							p,
							p.acceptor,
							before - status(p).spendableOutboundMsat
						);
						expect(back.error, label).to.equal(undefined);
						await p.settle();
						await finish(p, [{ to: p.opener, ...back }]);
						expectAgreed(p, 253, 0, label);
					}
					expect(writes, 'writes of a round').to.be.at.least(4);
				});

	describe('that leave the opener below its reserve', () => {
		/** At 2,500 sat/kw: 140 sats are left for the opener's own output, which is left out. */
		async function short(): Promise<{ p: IRatedPair; sent: ISent[] }> {
			const p = await ratedPair(s, { rules: NONE });
			expect(setRate(p, 2500)).to.include({ ok: true });
			await p.settle();
			const sent = cross(p, 2);
			await p.settle();
			expectAgreed(p, 2500, 3);
			expect(over(p)).to.equal(140 - RESERVE);
			return { p, sent };
		}

		it('stop neither a restart nor the payments that follow', async () => {
			const { p, sent } = await short();
			expect(status(p)).to.include({
				spendableOutboundMsat: 0n,
				spendableSpliceOutSats: 0n
			});
			// The acceptor waits until the opener has its reserve again.
			const from = p.link.sent.length;
			const more = offer(p, p.acceptor);
			expect(more.error).to.match(/cannot fund the additional HTLC/);
			await p.settle();
			expect(p.link.sent.length, 'nothing is sent').to.equal(from);
			await restartBoth(p);
			expectAgreed(p, 2500, 3, 'restarted');
			await finish(p, sent);
			expectAgreed(p, 2500);
			expect(over(p)).to.be.above(0);
			await payBothWays(p);
			expect(p.broadcasts).to.deep.equal([[], []]);
		});

		it('stop neither a splice out of the acceptor nor a lower rate of the opener', async () => {
			const { p, sent } = await short();
			await fundEraSplice({ p }, 'while short', ERA_SPLICE_OUT, p.acceptor);
			expect(setRate(p, 253)).to.include({ ok: true });
			await settleLong(p);
			expect(over(p)).to.be.above(0);
			await finish(p, sent);
			for (const i of [0, 1] as const)
				expect(status(p, i)).to.deep.include({
					feeratePerKw: 253,
					pending: null,
					htlcs: []
				});
			expect(p.errors).to.deep.equal([[], []]);
		});
	});

	// Until the opener's signature is here, the commitment that the acceptor
	// signs next still has the old rate.
	for (const [rates, theirs] of [
		[[2500], 2],
		[[2500, 10_000], 0]
	] as const) {
		const rate = rates[rates.length - 1];
		it(`one more, offered while a fall from ${rate} is on its way, waits until the opener can pay for it`, async () => {
			const p = await ratedPair(s, { rules: NONE });
			for (const to of rates) {
				expect(setRate(p, to)).to.include({ ok: true });
				await p.settle();
			}
			const sent = cross(p, theirs);
			await p.settle();
			expectAgreed(p, rate, 1 + theirs);
			// All that follows the update, in its order.
			p.link.hold(
				(m): boolean => m.from === p.opener && m.name !== 'UPDATE_FEE'
			);
			expect(setRate(p, 253)).to.include({ ok: true });
			await p.settle();
			expect(status(p, p.acceptor).pending).to.not.equal(null);
			const early = offer(p, p.acceptor);
			p.link.clearRules();
			p.link.release();
			await settleLong(p);
			expect(p.errors).to.deep.equal([[], []]);
			expect(early.error).to.match(/cannot fund the additional HTLC/);
			expectAgreed(p, 253, 1 + theirs);
			sent.push({ to: p.opener, ...offer(p, p.acceptor) });
			await p.settle();
			expectAgreed(p, 253, 2 + theirs);
			await finish(p, sent);
			expectAgreed(p, 253);
		});
	}
});
