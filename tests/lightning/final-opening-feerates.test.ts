/**
 * The two feerates a plain final channel opens with. Under mainnet's rules
 * they come from the fee estimate, and an offer outside the bounds is refused
 * before the acceptor uses a key for it. A regtest wallet without the rules
 * opens and answers byte for byte as before.
 *
 * The goldens (fixtures/final-opening-feerates-goldens.json) were captured
 * from this file on the engine without the rules: run it with
 * CAPTURE_FINAL_OPENING_FEERATES=1 to capture them again.
 */
import fs from 'fs';
import path from 'path';
import { expect } from 'chai';
import {
	decodeOpenChannel2Message,
	encodeOpenChannel2Message
} from '../../src/lightning/message/dual-funding';
import { MessageType } from '../../src/lightning/message/types';
import { scratch, type Scratch } from './helpers/channel-type-pairs';
import { conversionInit } from './helpers/conversion-managers';
import {
	digestOf,
	openPlainChannel,
	plainNodes,
	repeatable,
	type ILifeDigest,
	type ILifeSide,
	type ILiveNodes
} from './helpers/final-life';
import {
	offeredRates,
	openedTransactions,
	SetEstimate,
	valueOf
} from './helpers/final-rates';

const FILE = path.join(
	__dirname,
	'fixtures',
	'final-opening-feerates-goldens.json'
);

function expectGolden(title: string, value: unknown): void {
	const goldens = fs.existsSync(FILE)
		? (JSON.parse(fs.readFileSync(FILE, 'utf8')) as Record<string, unknown>)
		: {};
	if (process.env.CAPTURE_FINAL_OPENING_FEERATES) {
		goldens[title] = value;
		fs.writeFileSync(FILE, JSON.stringify(goldens, null, '\t') + '\n');
	}
	expect(value).to.deep.equal(goldens[title]);
}

type Amounts = NonNullable<Parameters<typeof openPlainChannel>[1]>;
type Sides = readonly [ILifeSide?, ILifeSide?];

const HOUR = 60 * 60 * 1000;
const COIN = 500_000;
const FUNDING = 400_000;

describe('The feerates of a final opening', function () {
	this.timeout(60_000);
	let s: Scratch;
	const lives: ILiveNodes[] = [];
	// Made once per process, over a wallet of its own.
	before((): void => {
		conversionInit();
	});
	beforeEach((): void => {
		s = scratch('final-rates-');
	});
	afterEach((): void => {
		for (const live of lives.splice(0)) live.close();
		s.release();
	});

	/** Everything one opening puts on the wire and signs, the same in every run. */
	const opening = (
		amounts: Amounts,
		sides?: Sides
	): Promise<{ live: ILiveNodes; bytes: ILifeDigest }> =>
		repeatable('final opening feerates', async () => {
			const live = await openPlainChannel(s, amounts, sides);
			lives.push(live);
			expect(
				live.nodes.map((n): string[] => n.errors),
				'errors of either node'
			).to.deep.equal([[], []]);
			return {
				live,
				bytes: digestOf({
					sent: live.sent,
					transactions: openedTransactions(live)
				})
			};
		});
	const nodes = (sides: Sides): ILiveNodes => {
		const live = plainNodes(s, sides);
		lives.push(live);
		return live;
	};
	/** The last index a wallet took a channel's keys at, null before its first. */
	const lastKey = (live: ILiveNodes, i: 0 | 1): string | null =>
		live.wallets[i].store.loadMetadata('channel_key_index_allocated');

	describe('without the rules', () => {
		const NAMED: Record<string, Amounts> = {
			'no rate named': {},
			'1000 for both named': {
				fundingFeeratePerkw: 1000,
				commitmentFeeratePerkw: 1000
			},
			'rates named that the rules refuse': {
				fundingFeeratePerkw: 100,
				commitmentFeeratePerkw: 5000
			}
		};
		for (const [name, amounts] of Object.entries(NAMED))
			it(`with ${name}, are what they were, byte for byte`, async () => {
				expectGolden(name, (await opening(amounts)).bytes);
				// Whatever a wallet's own estimate says, on either side.
				const sides = [
					{ feeEstimator: new SetEstimate(50) },
					{ feeEstimator: new SetEstimate(7) }
				] as const;
				expectGolden(name, (await opening(amounts, sides)).bytes);
			});

		it('are taken from a peer at any number but 0', async () => {
			for (const [funding, commitment] of [
				[1, 253],
				[253, 1],
				[253, 100_001]
			]) {
				const { live } = await opening({
					fundingFeeratePerkw: funding,
					commitmentFeeratePerkw: commitment
				});
				expect(offeredRates(live)).to.deep.equal([funding, commitment]);
			}
		});
	});

	describe("under mainnet's rules", () => {
		const under = (
			estimate?: SetEstimate,
			acceptor: SetEstimate = new SetEstimate()
		): Sides => [
			{ rules: true, ...(estimate && { feeEstimator: estimate }) },
			{ rules: true, feeEstimator: acceptor }
		];

		for (const [satPerVbyte, funding, commitment, fee] of [
			[1, 253, 253, 178],
			[5, 1250, 1250, 875],
			[10, 2500, 2500, 1750],
			[50, 12_500, 2500, 8750],
			[500, 125_000, 2500, 87_500]
		])
			it(`come from an estimate of ${satPerVbyte} sat/vB: ${funding} for the funding, ${commitment} for the commitment`, async () => {
				const estimated = await opening(
					{},
					// The acceptor's own estimate changes nothing.
					under(new SetEstimate(satPerVbyte), new SetEstimate(100))
				);
				expect(offeredRates(estimated.live)).to.deep.equal([
					funding,
					commitment
				]);
				const [tx, ours, theirs] = openedTransactions(estimated.live);
				expect(COIN - valueOf(tx), 'the funding fee').to.equal(fee);
				// 968 weight units, and the anchor that a side with nothing has not.
				for (const exit of [ours, theirs])
					expect(FUNDING - valueOf(exit), 'the commitment fee').to.equal(
						Math.floor((968 * commitment) / 1000) + 330
					);
				const named = await opening(
					{ fundingFeeratePerkw: funding, commitmentFeeratePerkw: commitment },
					under()
				);
				expect(estimated.bytes, 'both sides, byte for byte').to.deep.equal(
					named.bytes
				);
			});

		/** What an opening is refused with, and that nothing came of it. */
		const refusal = (
			live: ILiveNodes,
			amounts: Amounts = {}
		): { name: string; code?: string; message: string } => {
			const before = live.sent.length;
			let error: unknown;
			try {
				live.nodes[0].node.openChannelV2(live.nodes[1].node.getNodeId(), {
					fundingSatoshis: BigInt(FUNDING),
					...amounts,
					finalTaproot: true
				});
			} catch (thrown) {
				error = thrown;
			}
			expect(error, 'a refusal').to.be.an.instanceOf(Error);
			expect(live.sent.length, 'messages sent').to.equal(before);
			expect(live.nodes[0].node.listChannels()).to.deep.equal([]);
			return error as ReturnType<typeof refusal>;
		};

		it('are refused with no estimate, an old one, one from the future or one above 500 sat/vB, each in words of its own', async () => {
			const estimate = new SetEstimate();
			const live = nodes(under(estimate));
			const set = (satPerVbyte: number | null, ageMs = 0): SetEstimate =>
				Object.assign(estimate, { satPerVbyte, ageMs });
			const WAYS_OUT = /Try again shortly, or name fundingFeeratePerkw/;
			for (const [label, change, words] of [
				['none', (): unknown => set(null), /no fee estimate yet/i],
				['old', (): unknown => set(5, 2 * HOUR + 1), /older than 2 hours/],
				['future', (): unknown => set(5, -1000), /dated in the future/],
				['501', (): unknown => set(501), /501 sat\/vB.*above 500/]
			] as const) {
				change();
				const { code, message } = refusal(live);
				expect(code, label).to.equal('FEE_ESTIMATE_NOT_READY');
				expect(message, label).to.match(words);
				expect(message, label).to.match(WAYS_OUT);
				// Naming the commitment's rate does not help the funding's.
				expect(refusal(live, { commitmentFeeratePerkw: 500 }).code).to.equal(
					'FEE_ESTIMATE_NOT_READY'
				);
			}
			expect(lastKey(live, 0), 'no key was used up').to.equal(null);
			// One of almost 2 hours is still gone by.
			set(5, 2 * HOUR - 1000);
			live.nodes[0].node.openChannelV2(live.nodes[1].node.getNodeId(), {
				fundingSatoshis: BigInt(FUNDING),
				finalTaproot: true
			});
			await live.pump();
			expect(offeredRates(live)).to.deep.equal([1250, 1250]);
			expect(lastKey(live, 0)).to.not.equal(null);
		});

		it('are refused without an estimator, and with one that gives no time', () => {
			for (const feeEstimator of [
				undefined,
				{ estimateFee: async (): Promise<number> => 5 }
			]) {
				const live = nodes([
					{ rules: true, ...(feeEstimator && { feeEstimator }) },
					{ rules: true }
				]);
				const { code, message } = refusal(live);
				expect(code).to.equal('FEE_ESTIMATE_NOT_READY');
				expect(message).to.match(/no fee estimate yet/i);
			}
		});

		it('are the ones a caller names, so naming a funding rate always opens', async () => {
			for (const [label, named, estimate, offered] of [
				// With no estimate the commitment follows the named rate, held in the band.
				['none, 253', { fundingFeeratePerkw: 253 }, null, [253, 253]],
				['none, 800', { fundingFeeratePerkw: 800 }, null, [800, 800]],
				['none, 9000', { fundingFeeratePerkw: 9000 }, null, [9000, 2500]],
				// With one it follows the estimate.
				['5, 9000', { fundingFeeratePerkw: 9000 }, 5, [9000, 1250]],
				['600, 9000', { fundingFeeratePerkw: 9000 }, 600, [9000, 2500]],
				[
					'5, both',
					{ fundingFeeratePerkw: 300, commitmentFeeratePerkw: 2500 },
					5,
					[300, 2500]
				],
				['5, commitment', { commitmentFeeratePerkw: 253 }, 5, [1250, 253]],
				// The most a caller may name.
				[
					'250000',
					{ fundingSatoshis: 300_000n, fundingFeeratePerkw: 250_000 },
					null,
					[250_000, 2500]
				]
			] as const) {
				const { live } = await opening(named, under(new SetEstimate(estimate)));
				expect(offeredRates(live), label).to.deep.equal(offered);
			}
			const old = new SetEstimate(5, 3 * HOUR);
			const { live } = await opening({ fundingFeeratePerkw: 800 }, under(old));
			expect(offeredRates(live), 'an old estimate').to.deep.equal([800, 800]);
		});

		it("are refused as the caller's mistake outside 253 to 250000 for the funding and 253 to 2500 for the commitment", () => {
			const live = nodes(under(new SetEstimate(5)));
			for (const [named, words] of [
				[{ fundingFeeratePerkw: 252 }, /fundingFeeratePerkw.*253.*250000/],
				[{ fundingFeeratePerkw: 250_001 }, /fundingFeeratePerkw.*253.*250000/],
				[{ commitmentFeeratePerkw: 252 }, /commitmentFeeratePerkw.*253.*2500/],
				[{ commitmentFeeratePerkw: 2501 }, /commitmentFeeratePerkw.*253.*2500/]
			] as const) {
				const { name, message } = refusal(live, named);
				expect(name, message).to.equal('InvalidChannelOpenError');
				expect(message).to.match(words);
			}
		});

		it('are taken from a peer from 253 to 100000 for the commitment and from 253 up for the funding', async () => {
			// The offer of a wallet without the rules, its two rates replaced.
			const offer = async (): Promise<{
				live: ILiveNodes;
				send(funding: number, commitment: number): Promise<number[]>;
			}> => {
				const live = nodes([{}, { rules: true }]);
				live.nodes[0].node.openChannelV2(live.nodes[1].node.getNodeId(), {
					fundingSatoshis: BigInt(FUNDING),
					finalTaproot: true
				});
				const open = decodeOpenChannel2Message(live.sent[0].payload);
				return {
					live,
					async send(funding, commitment): Promise<number[]> {
						const from = live.sent.length;
						live.nodes[1].node.handlePeerMessage(
							live.nodes[0].node.getNodeId(),
							MessageType.OPEN_CHANNEL2,
							encodeOpenChannel2Message({
								...open,
								fundingFeeratePerkw: funding,
								commitmentFeeratePerkw: commitment
							})
						);
						return live.sent.slice(from).map((m): number => m.type);
					}
				};
			};
			const OUTSIDE = [
				[253, 252, /commitment feerate.*252.*253 to 100000/],
				[253, 100_001, /commitment feerate.*100001.*253 to 100000/],
				[252, 253, /funding feerate.*252.*253/],
				[1, 253, /funding feerate.*1 .*253/]
			] as const;
			for (const [funding, commitment] of [
				[253, 253],
				[253, 100_000],
				// Above what our own estimate or a caller here may set: the opener pays it.
				[4_294_967_295, 2500]
			]) {
				const { live, send } = await offer();
				for (const [f, c, words] of OUTSIDE) {
					expect(await send(f, c), `${f}/${c}`).to.deep.equal([
						MessageType.ERROR
					]);
					expect(live.sent.at(-1)!.payload.toString('latin1')).to.match(words);
					expect(live.nodes[1].errors.pop()).to.match(words);
				}
				expect(live.nodes[1].node.listChannels()).to.deep.equal([]);
				expect(lastKey(live, 1), 'no key was used up').to.equal(null);
				expect(
					await send(funding, commitment),
					`${funding}/${commitment}`
				).to.deep.equal([MessageType.ACCEPT_CHANNEL2]);
				expect(lastKey(live, 1)).to.not.equal(null);
				live.close();
			}
		});

		it('of an earlier version, which offers 253 for both, are taken', async () => {
			const { live } = await opening({}, [{}, { rules: true }]);
			expect(offeredRates(live)).to.deep.equal([253, 253]);
		});
	});
});
