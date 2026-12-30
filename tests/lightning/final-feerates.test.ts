/** The numbers behind the feerates of a plain final channel under mainnet's rules. */
import { expect } from 'chai';
import {
	farBelow,
	FAR_BELOW_BLOCKS,
	FEE_UPDATE_BLOCKS,
	finalOpeningFeerates,
	followingFeerate,
	highestFeerate,
	MAX_COMMITMENT_FEERATE,
	MAX_ESTIMATE_AGE_MS,
	offeredFeerateRefusal,
	reservedFeerate,
	usableEstimate
} from '../../src/lightning/channel/final-feerates';
import { calculateCommitmentFee } from '../../src/lightning/channel/commitment-builder';

const NOW = 1_800_000_000_000;
const MINUTE = 60_000;
const estimate = (
	satPerVbyte: number,
	ageMs = 0
): { satPerVbyte: number; timestamp: number } => ({
	satPerVbyte,
	timestamp: NOW - ageMs
});

/** What the opener's commitment costs with `n` payments above dust, anchors included. */
const cost = (rate: number, n: number): number =>
	Number(calculateCommitmentFee(rate, n, true, true)) + 660;

describe('The feerates of a plain final channel', () => {
	it('an estimate holds for 2 hours', () => {
		expect(usableEstimate(estimate(5), NOW)).to.deep.equal({ perKw: 1250 });
		expect(usableEstimate(estimate(5, 120 * MINUTE), NOW)).to.deep.equal({
			perKw: 1250
		});
		expect(MAX_ESTIMATE_AGE_MS).to.equal(120 * MINUTE);
		for (const [given, words] of [
			[null, /no fee estimate yet/i],
			[estimate(5, 120 * MINUTE + 1), /older than 2 hours/],
			[estimate(5, -1), /dated in the future/],
			[estimate(NaN), /no fee estimate yet/i],
			[estimate(0), /no fee estimate yet/i],
			[estimate(-1), /no fee estimate yet/i],
			[{ satPerVbyte: 5, timestamp: NaN }, /no fee estimate yet/i]
		] as const)
			expect(usableEstimate(given, NOW))
				.to.have.property('fault')
				.that.matches(words);
	});

	it('an opening takes both from the estimate, the commitment held from 253 to 2500', () => {
		const at = (satPerVbyte: number): unknown =>
			finalOpeningFeerates({}, estimate(satPerVbyte), NOW);
		for (const [satPerVbyte, funding, commitment] of [
			[0.5, 253, 253],
			[1, 253, 253],
			[1.012, 253, 253],
			[1.02, 255, 255],
			[5, 1250, 1250],
			[9.99, 2498, 2498],
			[10, 2500, 2500],
			[10.004, 2501, 2500],
			[50, 12_500, 2500],
			[500, 125_000, 2500]
		])
			expect(at(satPerVbyte), `${satPerVbyte} sat/vB`).to.deep.equal({
				fundingFeeratePerkw: funding,
				commitmentFeeratePerkw: commitment
			});
		// Refused and not held down, so that a person decides.
		for (const satPerVbyte of [500.1, 501, 5000])
			expect(at(satPerVbyte))
				.to.have.property('notReady')
				.that.matches(/above 500/);
	});

	it('an opening takes the rates that its caller names, inside their bounds', () => {
		const named = (
			fundingFeeratePerkw?: number,
			commitmentFeeratePerkw?: number,
			given: ReturnType<typeof estimate> | null = null
		): unknown =>
			finalOpeningFeerates(
				{ fundingFeeratePerkw, commitmentFeeratePerkw },
				given,
				NOW
			);
		const rates = (funding: number, commitment: number): unknown => ({
			fundingFeeratePerkw: funding,
			commitmentFeeratePerkw: commitment
		});
		expect(named(253, 253)).to.deep.equal(rates(253, 253));
		expect(named(250_000, 2500)).to.deep.equal(rates(250_000, 2500));
		// The commitment follows the estimate, and without one the named rate.
		expect(named(9000, undefined, estimate(5))).to.deep.equal(
			rates(9000, 1250)
		);
		expect(named(9000)).to.deep.equal(rates(9000, 2500));
		expect(named(700)).to.deep.equal(rates(700, 700));
		expect(named(700, undefined, estimate(5, 121 * MINUTE))).to.deep.equal(
			rates(700, 700)
		);
		expect(named(700, undefined, estimate(600))).to.deep.equal(
			rates(700, 2500)
		);
		expect(named(undefined, 2500, estimate(5))).to.deep.equal(
			rates(1250, 2500)
		);
		expect(named(undefined, 2500)).to.have.property('notReady');
		for (const [funding, commitment, words] of [
			[252, undefined, /fundingFeeratePerkw.*253.*250000/],
			[250_001, undefined, /fundingFeeratePerkw.*253.*250000/],
			[1000, 252, /commitmentFeeratePerkw.*253.*2500/],
			[1000, 2501, /commitmentFeeratePerkw.*253.*2500/],
			// Named wrongly, it is the caller's mistake whatever the estimate is.
			[undefined, 2501, /commitmentFeeratePerkw.*253.*2500/]
		] as const)
			expect(named(funding, commitment))
				.to.have.property('invalid')
				.that.matches(words);
	});

	it('an acceptor takes a commitment from 253 to 100000 and a funding from 253', () => {
		for (const [funding, commitment] of [
			[253, 253],
			[253, 100_000],
			[4_294_967_295, 253]
		])
			expect(offeredFeerateRefusal(funding, commitment)).to.equal(null);
		for (const [funding, commitment, words] of [
			[253, 252, /commitment feerate 252 /],
			[253, 100_001, /commitment feerate 100001 /],
			[252, 253, /funding feerate 252 /],
			[0, 253, /funding feerate 0 /]
		] as const)
			expect(offeredFeerateRefusal(funding, commitment)).to.match(words);
	});

	it('an opener follows an estimate that is a quarter or more away from its rate', () => {
		const follow = (
			rate: number,
			satPerKw: number,
			highest = MAX_COMMITMENT_FEERATE
		): unknown => followingFeerate(rate, satPerKw, highest);
		for (const [rate, to, moved] of [
			[1000, 1249, false],
			[1000, 1250, true],
			[1000, 751, false],
			[1000, 750, true],
			[1000, 1000, false],
			[253, 316, false],
			[253, 317, true]
		] as const)
			expect(follow(rate, to), `${rate} to ${to}`).to.deep.equal(
				moved ? { to } : null
			);
		// Held in the band first: at either end nothing moves it further.
		expect(follow(253, 1)).to.equal(null);
		expect(follow(2500, 1_000_000)).to.equal(null);
		expect(follow(2001, 1_000_000)).to.equal(null);
		expect(follow(2000, 1_000_000)).to.deep.equal({ to: 2500 });
		expect(follow(1000, 1)).to.deep.equal({ to: 253 });
		// One set by hand above the band comes back into it.
		expect(follow(10_000, 1_000_000)).to.deep.equal({ to: 2500 });
	});

	it('it rises as far as its room goes, if that is a quarter, and a fall needs none', () => {
		expect(followingFeerate(253, 2500, 1137)).to.deep.equal({ to: 1137 });
		expect(followingFeerate(253, 2500, 317)).to.deep.equal({ to: 317 });
		expect(followingFeerate(253, 2500, 316)).to.deep.equal({ withheld: 2500 });
		expect(followingFeerate(253, 2500, 0)).to.deep.equal({ withheld: 2500 });
		expect(followingFeerate(2500, 253, 0)).to.deep.equal({ to: 253 });
	});

	it('the highest rate leaves the reserve and the cost of all that the peer could still add', () => {
		const highest = (
			balanceSats: number,
			openHtlcs: number,
			peerCanAdd: number
		): number =>
			highestFeerate({
				balanceMsat: BigInt(balanceSats) * 1000n + 999n,
				reserveSats: 2000n,
				openHtlcs,
				peerCanAdd
			});
		// 20,000 of a 200,000 channel, 83 free slots.
		expect(highest(20_000, 0, 83)).to.equal(1137);
		for (const [open, more] of [
			[0, 0],
			[0, 2],
			[3, 80],
			[83, 0]
		])
			for (const rate of [253, 254, 1000, 1250, 2499, 2500]) {
				const enough = 2000 + cost(rate, open + more);
				expect(highest(enough, open, more)).to.be.at.least(rate);
				expect(highest(enough - 1, open, more)).to.be.below(rate);
			}
		expect(highest(2659, 0, 0), 'less than its reserve').to.equal(0);
		expect(highest(0, 0, 0)).to.equal(0);
	});

	it('what an opener keeps back of its own payments: the cost at twice the rate, 2500 at most', () => {
		for (const [rate, reserved] of [
			[253, 506],
			[1000, 2000],
			[1250, 2500],
			[1251, 2500],
			[2500, 2500],
			// Set by hand, above the band: never less than what stands.
			[2501, 2501],
			[100_000, 100_000]
		])
			expect(reservedFeerate(rate)).to.equal(reserved);
		expect(
			[253, 1250, 2500].map((r) => cost(reservedFeerate(r), 2))
		).to.deep.equal([1323, 3940, 3940]);
	});

	it('far below is under half the estimate, held down by nothing', () => {
		expect(farBelow(253, 506)).to.equal(false);
		expect(farBelow(253, 507)).to.equal(true);
		expect(farBelow(2500, 5000)).to.equal(false);
		expect(farBelow(2500, 5001)).to.equal(true);
		expect(FAR_BELOW_BLOCKS).to.equal(144);
		expect(FEE_UPDATE_BLOCKS).to.equal(6);
	});
});
