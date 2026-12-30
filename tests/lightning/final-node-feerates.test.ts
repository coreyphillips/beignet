/**
 * Two nodes under mainnet's rules with a plain final channel between them:
 * the opener's fee estimate sets the channel's rates when it opens, and moves
 * the commitment's while it lives.
 */
import { expect } from 'chai';
import { MessageType } from '../../src/lightning/message/types';
import type { LightningNode } from '../../src/lightning/node/lightning-node';
import type { IStructuredLog } from '../../src/lightning/node/types';
import { scratch, type Scratch } from './helpers/channel-type-pairs';
import { conversionInit } from './helpers/conversion-managers';
import {
	channelOf,
	mineOnBoth,
	openPlainChannel,
	readyChannel,
	type ILiveNodes
} from './helpers/final-life';
import { offeredRates, SetEstimate } from './helpers/final-rates';

describe('A plain final channel between two nodes under the rules', function () {
	this.timeout(120_000);
	let s: Scratch;
	const lives: ILiveNodes[] = [];
	before((): void => {
		conversionInit();
	});
	beforeEach((): void => {
		s = scratch('final-node-rates-');
	});
	afterEach((): void => {
		for (const live of lives.splice(0)) live.close();
		s.release();
	});

	interface IOpened {
		live: ILiveNodes;
		id: Buffer;
		ours: SetEstimate;
		theirs: SetEstimate;
		/** What both sides list. */
		rates(): (number | undefined)[];
		/** The sender of each update_fee since the last call. */
		updates(): number[];
		logged: { side: number; action: string; data: Record<string, unknown> }[];
	}
	/** Side 0 opens at 1 sat/vB, and the channel becomes ready. */
	async function opened(rules = true): Promise<IOpened> {
		const ours = new SetEstimate(1);
		const theirs = new SetEstimate(10);
		const live = await openPlainChannel(s, {}, [
			{ rules, feeEstimator: ours },
			{ rules, feeEstimator: theirs }
		]);
		lives.push(live);
		const logged: IOpened['logged'] = [];
		for (const [side, { node }] of live.nodes.entries())
			node.on('log', ({ category, action, data }: IStructuredLog): void => {
				if (category === 'fee') logged.push({ side, action, data });
			});
		await readyChannel(live);
		const id = Buffer.from(channelOf(live), 'hex');
		let read = 0;
		return {
			live,
			id,
			ours,
			theirs,
			logged,
			rates: () =>
				live.nodes.map(({ node }) => node.getChannel(id)!.feeratePerKw),
			updates(): number[] {
				const sent = live.sent.slice(read);
				read = live.sent.length;
				return sent
					.filter((m): boolean => m.type === MessageType.UPDATE_FEE)
					.map((m): number => m.from);
			}
		};
	}

	it("follows its opener's estimate at a block and as soon as updates are possible again", async () => {
		const { live, id, ours, rates, updates, logged } = await opened();
		expect(offeredRates(live)).to.deep.equal([253, 253]);
		expect(rates()).to.deep.equal([253, 253]);
		// The acceptor's own estimate, 10 sat/vB all along, moved nothing.
		expect(updates()).to.deep.equal([]);

		ours.satPerVbyte = 5;
		await mineOnBoth(live);
		expect(updates()).to.deep.equal([0]);
		expect(rates()).to.deep.equal([1250, 1250]);
		expect(logged.at(-1)).to.deep.equal({
			side: 0,
			action: 'final_update_sent',
			data: { channelId: id.toString('hex'), feeratePerKw: 253, to: 1250 }
		});

		// Six blocks later at the earliest.
		ours.satPerVbyte = 50;
		await mineOnBoth(live, undefined, 5);
		expect(updates()).to.deep.equal([]);
		await mineOnBoth(live);
		expect(updates()).to.deep.equal([0]);
		expect(rates()).to.deep.equal([2500, 2500]);

		// An old estimate moves nothing.
		Object.assign(ours, { satPerVbyte: 1, ageMs: 3 * 60 * 60 * 1000 });
		await mineOnBoth(live, undefined, 7);
		expect(updates()).to.deep.equal([]);
		// A fresh one does, without a block, once the peers are connected again.
		ours.ageMs = 0;
		live.reconnect();
		await live.pump();
		expect(updates()).to.deep.equal([0]);
		expect(rates()).to.deep.equal([253, 253]);
		expect(live.nodes.map((n): string[] => n.errors)).to.deep.equal([[], []]);
	});

	it('waits while a splice-in that was answered ok chooses its coins, and still knows when it last sent', async () => {
		const { live, id, ours, updates } = await opened();
		const node = live.nodes[0].node as unknown as Pick<
			LightningNode,
			'spliceIn'
		> & { fundingProvider: object };
		let none!: (error: Error) => void;
		Object.assign(node.fundingProvider, {
			selectSpliceInputs: () => new Promise((_, fail) => (none = fail)),
			resolveFinalSpliceInputs: (): void => undefined
		});
		for (const [satPerVbyte, afterwards] of [
			[5, [0]],
			[10, []]
		] as const) {
			expect(node.spliceIn(id, 10_000n, 1000)).to.include({ ok: true });
			await live.pump();
			ours.satPerVbyte = satPerVbyte;
			await mineOnBoth(live);
			expect(updates()).to.deep.equal([]);
			none(new Error('No coins'));
			await live.pump();
			await mineOnBoth(live);
			expect(updates()).to.deep.equal(afterwards);
		}
	});

	it('without the rules keeps the rate it opened with', async () => {
		const { live, ours, rates, updates } = await opened(false);
		ours.satPerVbyte = 50;
		await mineOnBoth(live, undefined, 7);
		live.reconnect();
		await live.pump();
		expect(updates()).to.deep.equal([]);
		expect(rates()).to.deep.equal([253, 253]);
	});

	it('says once on each side that a channel is far below the estimate', async () => {
		// The acceptor cannot change it, and the opener finds no estimate.
		const { live, id, ours, theirs, logged } = await opened();
		ours.satPerVbyte = null;
		theirs.satPerVbyte = 100;
		await mineOnBoth(live, undefined, 150);
		expect(logged).to.deep.equal([
			{
				side: 1,
				action: 'final_feerate_far_below',
				data: {
					channelId: id.toString('hex'),
					feeratePerKw: 253,
					estimatePerKw: 25_000,
					blocks: 144
				}
			}
		]);
	});

	it('is not spliced below 253 sat/kw: neither quoted, nor in, nor out', async () => {
		for (const rules of [true, false]) {
			const { live, id } = await opened(rules);
			const { node } = live.nodes[0];
			for (const [name, call] of Object.entries({
				quote: (rate: number): unknown => node.spliceQuote(id, 'out', rate),
				in: (rate: number): unknown => node.spliceIn(id, 10_000n, rate),
				out: (rate: number): unknown => node.spliceOut(id, 1n, rate)
			})) {
				const refusal = (rate: number): string => {
					try {
						call(rate);
						return 'taken';
					} catch (error) {
						return (error as Error).message;
					}
				};
				if (rules)
					expect(refusal(252), name).to.match(/fundingFeeratePerkw.*253/);
				else expect(refusal(252), name).to.not.match(/fundingFeeratePerkw/);
				expect(refusal(253), name).to.not.match(/fundingFeeratePerkw/);
			}
			live.close();
		}
	});
});
