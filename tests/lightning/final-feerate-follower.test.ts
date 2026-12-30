/**
 * How the opener of a plain final channel follows the fee estimate while the
 * channel lives, and the word about a channel that is far below it.
 */
import { expect } from 'chai';
import type { IFinalFeerate } from '../../src/lightning/channel/final-feerates';
import {
	FinalFeerateFollower,
	type FinalFeerateEvent
} from '../../src/lightning/node/final-feerate-follower';
import { scratch, type Scratch } from './helpers/channel-type-pairs';
import { conversionInit } from './helpers/conversion-managers';
import {
	expectAgreed,
	payBothWays,
	ratedPair,
	restartBoth,
	setRate
} from './helpers/final-rates';

const HOUR = 60 * 60 * 1000;
const ID = 'aa'.repeat(32);

/** A follower over channels, an estimate and a clock that the test sets. */
function world(
	channels: IFinalFeerate[],
	follows = true
): {
	follower: FinalFeerateFollower;
	estimate: { satPerVbyte: number; timestamp: number } | null;
	sent: [string, number][];
	told: FinalFeerateEvent[];
	refuse?: string;
	/** Set the estimate, now or `ageMs` ago, and let a block pass. */
	block(satPerVbyte?: number | null, ageMs?: number): void;
	height: number;
} {
	const w: ReturnType<typeof world> = {
		estimate: null,
		sent: [],
		told: [],
		height: 100,
		follower: undefined as never,
		block(satPerVbyte, ageMs = 0): void {
			if (satPerVbyte !== undefined)
				w.estimate =
					satPerVbyte === null
						? null
						: { satPerVbyte, timestamp: Date.now() - ageMs };
			w.height++;
			w.follower.look();
		}
	};
	w.follower = new FinalFeerateFollower({
		height: (): number => w.height,
		estimate: (): typeof w.estimate => w.estimate,
		feerates: (only): IFinalFeerate[] =>
			channels.filter((c): boolean => !only || c.channelId === only),
		...(follows && {
			update: (channelId, rate): { ok: boolean; error?: string } => {
				if (w.refuse) return { ok: false, error: w.refuse };
				w.sent.push([channelId, rate]);
				channels.find((c): boolean => c.channelId === channelId)!.feeratePerKw =
					rate;
				return { ok: true };
			}
		}),
		tell: (event): void => {
			w.told.push(event);
		}
	});
	return w;
}
const opener = (
	feeratePerKw = 253,
	highestFeeratePerKw = 100_000
): IFinalFeerate => ({ channelId: ID, feeratePerKw, highestFeeratePerKw });

describe('The opener follows the fee estimate', () => {
	it('sends an update when the estimate is a quarter or more away, held from 253 to 2500', () => {
		const w = world([opener()]);
		w.block(null);
		w.block(1);
		w.block(1.2);
		expect(w.sent).to.deep.equal([]);
		w.block(5);
		expect(w.sent).to.deep.equal([[ID, 1250]]);
		for (let n = 0; n < 6; n++) w.block(5.9);
		expect(w.sent).to.have.length(1);
		w.block(100);
		expect(w.sent.at(-1)).to.deep.equal([ID, 2500]);
		for (let n = 0; n < 6; n++) w.block(1);
		expect(w.sent.at(-1)).to.deep.equal([ID, 253]);
		expect(
			w.told.filter((e) => e.action === 'final_update_sent')
		).to.deep.equal([
			{
				action: 'final_update_sent',
				channelId: ID,
				feeratePerKw: 253,
				to: 1250
			},
			{
				action: 'final_update_sent',
				channelId: ID,
				feeratePerKw: 1250,
				to: 2500
			},
			{
				action: 'final_update_sent',
				channelId: ID,
				feeratePerKw: 2500,
				to: 253
			}
		]);
	});

	it('does not go by an estimate of more than 2 hours, or one from the future', () => {
		const w = world([opener()]);
		w.block(5, 2 * HOUR + 1000);
		w.block(5, -60_000);
		w.block(NaN);
		w.block(-1);
		expect(w.sent).to.deep.equal([]);
		w.block(5, 2 * HOUR - 1000);
		expect(w.sent).to.deep.equal([[ID, 1250]]);
	});

	it('sends one in 6 blocks at most, whatever the estimate does', () => {
		const w = world([opener()]);
		const at: number[] = [];
		for (let n = 0; n < 100; n++) {
			const before = w.sent.length;
			w.block(n % 2 ? 1 : 50);
			w.follower.look(ID);
			if (w.sent.length > before) at.push(w.height);
		}
		expect(w.sent.length).to.be.within(2, 17);
		at.slice(1).forEach((height, i): void => {
			expect(height - at[i]).to.be.at.least(6);
		});
	});

	it('leaves a channel that may not be changed now alone, and looks again at the next block', () => {
		const channel = opener();
		delete channel.highestFeeratePerKw;
		const w = world([channel]);
		w.block(50);
		w.block(50);
		expect(w.sent).to.deep.equal([]);
		expect(w.told).to.deep.equal([]);
		channel.highestFeeratePerKw = 100_000;
		w.block(50);
		expect(w.sent).to.deep.equal([[ID, 2500]]);
	});

	it('looks at one channel as soon as its updates are possible again', () => {
		const other = { ...opener(), channelId: 'bb'.repeat(32) };
		const w = world([opener(), other]);
		w.estimate = { satPerVbyte: 5, timestamp: Date.now() };
		w.follower.look(ID);
		expect(w.sent).to.deep.equal([[ID, 1250]]);
		w.follower.look(ID);
		expect(w.sent).to.have.length(1);
		w.block();
		expect(w.sent.slice(1)).to.deep.equal([[other.channelId, 1250]]);
	});

	it('rises as far as the room goes, and says once that it cannot', () => {
		const channel = opener(253, 1137);
		const w = world([channel]);
		w.block(50);
		expect(w.sent).to.deep.equal([[ID, 1137]]);
		for (let n = 0; n < 20; n++) w.block(50);
		expect(w.sent).to.have.length(1);
		const withheld = (): FinalFeerateEvent[] =>
			w.told.filter((e) => e.action === 'final_update_withheld');
		expect(withheld()).to.deep.equal([
			{
				action: 'final_update_withheld',
				channelId: ID,
				feeratePerKw: 1137,
				to: 2500,
				highestFeeratePerKw: 1137
			}
		]);
		// The estimate comes down to the rate, and goes up again.
		w.block(4);
		for (let n = 0; n < 7; n++) w.block(50);
		expect(withheld()).to.have.length(2);
		channel.highestFeeratePerKw = 1500;
		w.block(50);
		expect(w.sent.slice(1)).to.deep.equal([[ID, 1500]]);
	});

	it('a refused update is told once, and is no update', () => {
		const w = world([opener()]);
		w.refuse = 'Error: held';
		w.block(5);
		w.block(5);
		expect(w.told).to.deep.equal([
			{
				action: 'final_update_withheld',
				channelId: ID,
				feeratePerKw: 253,
				to: 1250,
				highestFeeratePerKw: 100_000,
				error: 'Error: held'
			}
		]);
		w.refuse = undefined;
		w.block(5);
		expect(w.sent).to.deep.equal([[ID, 1250]]);
	});

	it('sends nothing without the rules', () => {
		const w = world([opener()], false);
		for (let n = 0; n < 10; n++) w.block(50);
		w.follower.look(ID);
		expect(w.sent).to.deep.equal([]);
	});

	describe('a channel under half the estimate', () => {
		const below = (w: ReturnType<typeof world>): FinalFeerateEvent[] =>
			w.told.filter((e) => e.action === 'final_feerate_far_below');
		// An acceptor's channel, or an asset channel: nobody here may change it.
		const still = (): IFinalFeerate => ({ channelId: ID, feeratePerKw: 253 });

		for (const follows of [true, false])
			it(`is told once when that lasts 144 blocks, ${
				follows ? 'under' : 'without'
			} the rules`, () => {
				const w = world([still()], follows);
				for (let n = 0; n < 144; n++) w.block(3);
				expect(below(w)).to.deep.equal([]);
				w.block(3);
				expect(below(w)).to.deep.equal([
					{
						action: 'final_feerate_far_below',
						channelId: ID,
						feeratePerKw: 253,
						estimatePerKw: 750,
						blocks: 144
					}
				]);
				for (let n = 0; n < 300; n++) w.block(3);
				expect(below(w)).to.have.length(1);
				// It ends, and a new one begins.
				w.block(2);
				for (let n = 0; n < 145; n++) w.block(3);
				expect(below(w)).to.have.length(2);
			});

		it('a block without a fresh estimate is no look: it ends nothing', () => {
			const w = world([still()]);
			for (let n = 0; n < 144; n++) w.block(n % 10 ? 3 : null);
			w.block(3);
			w.block(3);
			expect(below(w)).to.have.length(1);
		});

		it('one look at half the estimate or above starts the count again', () => {
			const w = world([still()]);
			for (let n = 0; n < 143; n++) w.block(3);
			w.block(2);
			for (let n = 0; n < 144; n++) w.block(3);
			expect(below(w)).to.deep.equal([]);
			w.block(3);
			expect(below(w)).to.have.length(1);
		});

		it('a channel that is gone is forgotten', () => {
			const channels = [still()];
			const w = world(channels);
			for (let n = 0; n < 100; n++) w.block(3);
			const [gone] = channels.splice(0);
			w.block(3);
			channels.push(gone);
			for (let n = 0; n < 144; n++) w.block(3);
			expect(below(w)).to.deep.equal([]);
		});
	});
});

describe('An estimate that swings at each block for 100 blocks', function () {
	this.timeout(120_000);
	let s: Scratch;
	before((): void => {
		conversionInit();
	});
	beforeEach((): void => {
		s = scratch('final-swing-');
	});
	afterEach((): void => s.release());

	it('costs 17 updates of five messages at most, nothing on the chain and no payment', async () => {
		const p = await ratedPair(s);
		const estimate = { satPerVbyte: 1, timestamp: Date.now() };
		let updates = 0;
		let height = 0;
		const follower = (): FinalFeerateFollower =>
			new FinalFeerateFollower({
				height: (): number => height,
				estimate: (): typeof estimate => estimate,
				feerates: (only): IFinalFeerate[] =>
					p.managers[p.opener].finalFeerates(only),
				update: (_id, rate): { ok: boolean; error?: string } => {
					updates++;
					return setRate(p, rate);
				},
				tell: (): void => undefined
			});
		let following = follower();
		const from = p.link.sent.length;
		while (height < 100) {
			estimate.satPerVbyte = ++height % 2 ? 10 : 1;
			following.look();
			await p.settle();
		}
		expect(updates).to.be.within(10, 17);
		expect(p.link.sent.length - from).to.equal(updates * 5);
		const rate = p.stores[0].loadFinalUpdateStatus(p.id)!.feeratePerKw;
		expectAgreed(p, rate);
		await payBothWays(p);
		// A restart forgets when the last one went out, so one more may go early.
		await restartBoth(p);
		following = follower();
		estimate.satPerVbyte = rate === 253 ? 10 : 1;
		following.look();
		await p.settle();
		expectAgreed(p, rate === 253 ? 2500 : 253);
	});
});
