/**
 * The limits of a commitment's child under mainnet's rules, by the numbers
 * they were agreed on: 300,000 sats are this side's, each payment is 50,000,
 * and the commitment pays 10 sat/vB.
 */
import { expect } from 'chai';
import type * as Price from '../../src/lightning/chain/exit-child-price';

/** The function, or "not implemented" on a tree without it. */
function priced(): typeof Price {
	try {
		return require('../../src/lightning/chain/exit-child-price');
	} catch {
		throw new Error('not implemented: src/lightning/chain/exit-child-price');
	}
}

const TIP = 800_000;
/** The claims of a received payment: this side's commitment, and the peer's. */
const OURS = 276;
const PEERS = 140;

describe("Mainnet's rules: what a commitment's child may cost", () => {
	type Input = Parameters<typeof Price.exitChildPrice>[0];
	const commitment = (payments: number, rate = 10): Input['commitment'] => {
		const vsize = 240 + 43 * payments;
		return { fee: rate * vsize, vsize };
	};
	/** The first child, at a live rate: its rate with the commitment and what it pays, or none. */
	const first = (
		payments: number,
		live: number,
		o: Partial<Input> & { claim?: number } = {}
	): { rate?: number; fee?: number; held: boolean } => {
		const { claim = OURS, ...rest } = o;
		const { exitChildPrice, EXIT_CHILD_VBYTES } = priced();
		const of = o.commitment ?? commitment(payments);
		const { target, most, held } = exitChildPrice({
			worth: {
				rest: 300_000,
				...(payments && {
					payments: {
						value: 50_000 * payments,
						vsize: claim * payments,
						expiry: TIP + 18
					}
				})
			},
			commitment: of,
			children: [],
			current: of.fee / of.vsize,
			tip: TIP,
			vsize: EXIT_CHILD_VBYTES,
			rate: Math.max(Math.ceil(1.5 * live), 10),
			live,
			...rest
		});
		if (target === undefined) return { held };
		const all = of.vsize + EXIT_CHILD_VBYTES;
		const fee = Math.min(
			Math.ceil(target * all) - of.fee,
			most(EXIT_CHILD_VBYTES)
		);
		return { rate: Math.round((10 * (fee + of.fee)) / all) / 10, fee, held };
	};

	it('brings what comes home without a deadline to the live rate, up to a tenth of it', () => {
		expect(first(0, 50)).to.deep.equal({ rate: 50, fee: 17_950, held: false });
		expect(first(0, 79)).to.include({ rate: 79, held: false });
		expect(first(0, 80), 'waits').to.deep.equal({ held: true });
	});

	it('goes for payments at the rate at which it and their claims cost half of them', () => {
		expect(first(1, 20)).to.include({ rate: 30, held: false });
		expect(first(1, 26).rate, 'by the payment').to.equal(38.3);
		expect(first(1, 26).held).to.equal(true);
		expect(first(1, 60).rate, 'by the rest').to.equal(60);
		expect(first(1, 60).held).to.equal(true);
		expect(first(1, 300).rate).to.equal(38.3);
		expect(first(10, 300).rate, 'ten').to.equal(71.4);
		expect(first(10, 300, { claim: PEERS }).rate).to.equal(114.8);
	});

	it('costs no more than the limits, whatever the estimate is', () => {
		for (const [payments, most] of [
			[0, 30_000],
			[1, 30_000],
			[10, 53_100]
		])
			for (let live = 10; live <= 5_000; live += 7) {
				const { fee = 0 } = first(payments, live);
				expect(fee, `${payments} at ${live}`).to.be.at.most(most);
			}
	});

	it('never brings the two above 500 sat/vB', () => {
		const large = {
			rest: 1e9,
			payments: { value: 1e9, vsize: OURS, expiry: TIP + 18 }
		};
		expect(first(1, 400, { worth: large }).rate).to.be.within(490, 510);
	});

	it('takes what is left of the sum of an asset channel for either', () => {
		const asset = (left: number, payments = 0): Input['worth'] => ({
			rest: 330,
			left,
			...(payments && { payments: { value: 0, vsize: 0, expiry: TIP + 18 } })
		});
		expect(first(0, 60, { worth: asset(25_000) })).to.deep.equal({
			rate: 60,
			fee: 22_020,
			held: false
		});
		expect(first(0, 70, { worth: asset(25_000) })).to.deep.equal({
			held: true
		});
		expect(first(1, 60, { worth: asset(25_000, 1) })).to.include({
			fee: 25_000,
			held: true
		});
		expect(first(1, 60, { worth: asset(100, 1) })).to.deep.equal({
			held: true
		});
	});

	describe('and when there is a new one', () => {
		const of = commitment(1, 1);
		const child = (rate: number): Partial<Input> => ({
			commitment: of,
			children: [{ fee: rate * (of.vsize + 167) - of.fee, vsize: 167 }],
			current: rate
		});

		it('leaves a commitment that pays the deadline rate alone while the deadline is far, unless it was refused', () => {
			const far = {
				rest: 300_000,
				payments: { value: 50_000, vsize: OURS, expiry: TIP + 19 }
			};
			expect(first(1, 1, { worth: far })).to.deep.equal({ held: false });
			expect(first(1, 1, { worth: far, refused: true }).rate).to.equal(15);
			expect(first(1, 1).rate, 'near').to.equal(15);
		});

		it('rises by half, every 2 blocks near the deadline and every 6 before, up to 100 by itself', () => {
			const at = (since: number, left: number): number | undefined =>
				first(1, 1, {
					...child(10),
					since: TIP - since,
					worth: {
						rest: 0,
						payments: { value: 500_000, vsize: OURS, expiry: TIP + left }
					}
				}).rate;
			expect([at(1, 18), at(2, 18)]).to.deep.equal([undefined, 15]);
			expect([at(5, 19), at(6, 19)]).to.deep.equal([undefined, 15]);
			const rates = [10];
			for (let next: number | undefined = 10; next !== undefined; ) {
				next = first(1, 1, {
					...child(rates.at(-1)!),
					since: TIP - 2,
					worth: {
						rest: 0,
						payments: { value: 500_000, vsize: OURS, expiry: TIP + 18 }
					}
				}).rate;
				if (next !== undefined) rates.push(next);
			}
			expect(rates).to.deep.equal([10, 15, 22.5, 33.8, 50.7, 76.1, 100]);
		});

		it('follows the live rate once that is half as high again, or goes just above it once the server refused', () => {
			const rest = { rest: 300_000 };
			const at = (live: number, o: Partial<Input> = {}): number | undefined =>
				first(0, live, { ...child(10), since: TIP - 6, worth: rest, ...o })
					.rate;
			expect([at(14), at(15), at(5)]).to.deep.equal([undefined, 15, undefined]);
			expect(at(15, { since: TIP - 5 })).to.equal(undefined);
			expect(at(12, { refused: true })).to.equal(13);
			expect(at(12, { refused: true, since: TIP - 5 })).to.equal(undefined);
			expect(at(10, { refused: true }), 'at the estimate').to.equal(11);
			expect(at(9, { refused: true })).to.equal(undefined);
		});

		it('rises by half for what comes home, too, where the server refused that rate, up to 100 by itself', () => {
			const at = (rate: number, o: Partial<Input> = {}): number | undefined =>
				first(0, 9, {
					...child(rate),
					since: TIP - 6,
					worth: { rest: 1e6 },
					refused: true,
					again: true,
					...o
				}).rate;
			expect([at(10), at(80), at(100)]).to.deep.equal([15, 100, undefined]);
			expect(at(10, { since: TIP - 5 })).to.equal(undefined);
			expect(at(10, { again: false }), 'not yet').to.equal(undefined);
			expect(at(10, { live: 12 }), 'from the estimate').to.equal(13);
			const tenth = [50_000, 40_000].map((rest) => at(10, { worth: { rest } }));
			expect(tenth, 'up to a tenth').to.deep.equal([11.7, undefined]);
			expect(
				first(0, 5, { refused: true, again: true }).rate,
				'one that pays 10 itself'
			).to.equal(15);
		});

		it('has none for what comes home while there is no estimate', () => {
			const { exitChildPrice } = priced();
			expect(
				exitChildPrice({
					worth: { rest: 300_000 },
					commitment: of,
					children: [],
					current: 1,
					tip: TIP,
					vsize: 167,
					rate: 10,
					refused: true
				})
			)
				.to.include({ held: false })
				.and.not.have.property('target');
		});
	});
});
