/**
 * The cap of a final channel. Under mainnet's rules a channel's funding output
 * holds at most 5,000,000 sats, both sides' parts together. Each side holds
 * the cap by itself at each of the four places where a channel's size is
 * agreed: an opening, a splice of a bitcoin channel, a splice of an asset
 * channel, and a switch to an asset. The way back to bitcoin is open at any
 * size.
 *
 * A channel that already holds more may stay as it is or shrink, and may not
 * grow. Without the rules, on regtest, no size is refused.
 */
import { expect } from 'chai';
import sinon from 'sinon';
import { Transaction } from 'bitcoinjs-lib';
import { FinalSpliceSession } from '../../src/lightning/channel/final-splice-session';
import type { ChannelManager } from '../../src/lightning/channel/channel-manager';
import {
	decodeAcceptChannel2Message,
	encodeAcceptChannel2Message
} from '../../src/lightning/message/dual-funding';
import {
	decodeSpliceAckMessage,
	encodeSpliceAckMessage
} from '../../src/lightning/message/splice';
import { MessageType } from '../../src/lightning/message/types';
import { SpliceRefusalCode } from '../../src/lightning/node/types';
import type { SqliteStorage } from '../../src/lightning/storage/sqlite-storage';
import { FIT_TERMS, scratch, type Scratch } from './helpers/channel-type-pairs';
import { REF, startFunding } from './helpers/conversion-funding';
import {
	adoptBoth,
	assembledChildOf,
	assetEraSplice,
	ERA_SPLICE_OUT,
	laterRun,
	lockRun,
	startAssetEraSplice,
	type ILockRun
} from './helpers/conversion-lock';
import {
	abandoned,
	agreeOnTerms,
	conversionInit,
	conversionPair,
	startConversion,
	STUB_COIN,
	STUB_FEE_SATS,
	STUB_WITHDRAWAL_SATS,
	stubConversionDescription,
	type IConversionPair,
	type IPairOptions
} from './helpers/conversion-managers';
import { settleLong } from './helpers/conversion-two-exits';
import {
	channelOf,
	connectManagers,
	mineOnBoth,
	openPlainChannel,
	plainNodes,
	readyChannel,
	spliceCoin,
	type ILifeSide,
	type ILiveNodes
} from './helpers/final-life';
import {
	enterNetwork,
	FIXTURE_NETWORKS,
	records,
	type FixtureNetworkName
} from './helpers/final-network';
import { SetEstimate } from './helpers/final-rates';
import { RECORD_SPLICE } from './helpers/record-splice-host';

const CAP = 5_000_000n;
/** What a pair of the fixture holds without more. */
const PAIR = 140_000n;
const over = (sats: bigint): string =>
	`A final channel holds at most 5000000 sats, and this one would hold ${sats}`;
const RATES = { fundingFeeratePerkw: 1000, commitmentFeeratePerkw: 1000 };
/** Which of the two sides hold to mainnet's rules. */
type Rules = readonly [boolean, boolean];

describe('The cap of a final channel', function () {
	this.timeout(240_000);
	let s: Scratch;
	const lives: ILiveNodes[] = [];
	before((): void => {
		conversionInit();
	});
	beforeEach((): void => {
		s = scratch('final-cap-');
	});
	afterEach((): void => {
		sinon.restore();
		STUB_COIN.salt = '';
		for (const live of lives.splice(0)) live.close();
		s.release();
	});

	// -------------------------------------------------------------------
	// The four places, each with a size that one side asks for
	// -------------------------------------------------------------------

	const side = (rules: boolean): ILifeSide => ({
		rules,
		feeEstimator: new SetEstimate(4),
		funds: 6_000_000
	});
	const pairOf = (rules: Rules): ILiveNodes => {
		const live = plainNodes(s, [side(rules[0]), side(rules[1])]);
		lives.push(live);
		return live;
	};
	/** Side 0 asks for a channel of `sats`. The text of a refusal at once, or undefined. */
	const open = (live: ILiveNodes, sats: bigint): string | undefined => {
		try {
			live.nodes[0].node.openChannelV2(live.nodes[1].node.getNodeId(), {
				fundingSatoshis: sats,
				...RATES,
				finalTaproot: true
			});
			return undefined;
		} catch (error) {
			return (error as Error).message;
		}
	};
	const sentIn = (live: ILiveNodes, type: MessageType): number =>
		live.sent.filter((m): boolean => m.type === type).length;
	const lastKey = (store: SqliteStorage): string | null =>
		store.loadMetadata('channel_key_index_allocated');
	const fundingValue = (store: SqliteStorage, id: string): bigint => {
		const opening = store.loadFinalOpening(id)!;
		return BigInt(
			Transaction.fromHex(opening.fundingTxHex).outs[opening.fundingOutputIndex]
				.value
		);
	};

	/** The options of a pair that holds `sats`, whose sides hold to the rules or not. */
	const holding = (sats: bigint, rules: Rules): IPairOptions => ({
		// The acceptor's part covers its reserve, a hundredth of the largest one.
		terms: {
			...FIT_TERMS,
			acceptorSats: 100_000,
			moreSats: Number(sats - PAIR)
		},
		built: (m: ChannelManager, i): void => {
			if (!rules[i]) return;
			const { config } = m as unknown as {
				config: { finalOpening: { storage: SqliteStorage } };
			};
			records().turnOnMainnetRules(config.finalOpening.storage);
		}
	});
	const plain = (sats: bigint, rules: Rules): Promise<IConversionPair> =>
		conversionPair(s, 'plain', holding(sats, rules));
	/** The same pair, switched to an asset, which it holds no more sats for. */
	async function asset(sats: bigint, rules: Rules): Promise<ILockRun> {
		const r = await lockRun(s, 'plain', holding(sats, rules));
		await adoptBoth(r);
		return r;
	}
	const textOf = (error: unknown): string =>
		error instanceof Error ? error.message : String(error);
	/** What the sessions of a plain splice refuse, in order. */
	function refusedSplices(): string[] {
		const texts: string[] = [];
		const { receive } = FinalSpliceSession.prototype;
		sinon.stub(FinalSpliceSession.prototype, 'receive').callsFake(function (
			this: FinalSpliceSession,
			...args: Parameters<typeof receive>
		): void {
			try {
				receive.apply(this, args);
			} catch (error) {
				texts.push(textOf(error));
				throw error;
			}
		});
		return texts;
	}
	/** Side 0 splices `sats` into a bitcoin channel, to the end of the talk. */
	async function spliceIn(p: IConversionPair, sats: bigint): Promise<string> {
		const { coin, provider } = spliceCoin(Number(sats) + 500);
		for (const m of p.managers) m.setFundingProvider(provider as never);
		try {
			p.managers[0].startFinalSplice(p.channelId, {
				...ERA_SPLICE_OUT,
				localDelta: String(sats),
				inputs: [{ prevTxHex: coin.toHex(), vout: 0, sequence: 0xfffffffd }],
				outputs: []
			});
		} catch (error) {
			return textOf(error);
		}
		await p.settle();
		return 'started';
	}
	/** What a funded splice would hold, at each side. */
	const spliced = (p: IConversionPair): (bigint | undefined)[] =>
		p.stores.map((store): bigint | undefined => {
			const last = store.loadFinalSpliceAttempts(p.id).at(-1);
			if (!last?.funded) return undefined;
			const { fundingOutputIndex } = last.candidate!.funding;
			return BigInt(
				Transaction.fromHex(last.funded).outs[fundingOutputIndex].value
			);
		});
	/** Side `from` starts a switch whose opener puts `sats` in. */
	async function switchWith(
		p: IConversionPair,
		sats: bigint,
		from: 0 | 1 = 0
	): Promise<string> {
		agreeOnTerms(p, {
			contributions: { opener: String(sats), acceptor: '0' }
		});
		try {
			await startConversion(p.managers[from], p.channelId, { reference: REF });
			return 'started';
		} catch (error) {
			return textOf(error);
		}
	}
	/**
	 * Side `from` switches an asset channel back while the opener, who holds the
	 * units, adds `sats`, until both sides have adopted the bitcoin channel. The
	 * opener's coin pays what it adds, the fee and the output of its units.
	 */
	async function switchBack(
		r: ILockRun,
		sats: bigint,
		from: 0 | 1
	): Promise<void> {
		const { p } = r;
		STUB_COIN.salt = ' back';
		for (const host of p.hosts)
			host.describe = (ctx, _proposals, bitcoin): unknown => {
				const d = stubConversionDescription(ctx, host.termsFor(ctx), bitcoin);
				const paid = sats + STUB_WITHDRAWAL_SATS + STUB_FEE_SATS;
				return {
					...d,
					outputs: d.outputs.map((o) =>
						o.kind === 'withdrawal'
							? { ...o, valueSats: STUB_WITHDRAWAL_SATS }
							: o.kind === 'change'
							? { ...o, valueSats: o.valueSats - paid }
							: o
					)
				};
			};
		const { start } = await startFunding(p, from, {
			contributions: { opener: String(sats), acceptor: '0' }
		});
		expect(start.error).to.equal(undefined);
		await settleLong(p);
		expect(p.errors).to.deep.equal([[], []]);
		await adoptBoth(laterRun(r, 'asset'));
	}
	const typesOf = (p: IConversionPair): string[] =>
		p.stores.map((store): string => store.loadFinalChannelType(p.id)!.type);
	/** What the live funding output of a channel holds, by a side's own record. */
	const heldBy = (store: SqliteStorage, id: string): bigint => {
		const live = store.loadFinalActiveFunding(id)!;
		return BigInt(
			Transaction.fromHex(live.fundingTxHex).outs[live.fundingOutputIndex].value
		);
	};
	const typesFrom = (p: IConversionPair, i: 0 | 1, mark = 0): number[] =>
		p.link.sent
			.slice(mark)
			.filter((m): boolean => m.from === i)
			.map((m): number => m.type);

	for (const network of Object.keys(FIXTURE_NETWORKS) as FixtureNetworkName[])
		describe(`on ${network} under mainnet's rules`, () => {
			const both: Rules = network === 'regtest' ? [true, true] : [false, false];
			beforeEach((): void => {
				s.closing(enterNetwork(network));
			});

			it('is met by an opening and not passed, before a key is used', async () => {
				const live = pairOf(both);
				expect(open(live, CAP + 1n)).to.contain(over(CAP + 1n));
				const manager = live.nodes[0].node.getChannelManager();
				expect(manager.finalCapacityLimit(CAP)).to.equal(null);
				expect(manager.finalCapacityLimit(CAP + 1n)).to.equal(over(CAP + 1n));
				expect(live.sent).to.deep.equal([]);
				expect(lastKey(live.wallets[0].store)).to.equal(null);

				expect(open(live, CAP)).to.equal(undefined);
				await live.pump();
				expect(live.nodes.map((n) => n.errors)).to.deep.equal([[], []]);
				expect(fundingValue(live.wallets[1].store, channelOf(live))).to.equal(
					CAP
				);
			});

			it('is met by a splice of a bitcoin channel and not passed', async () => {
				const more = 10_000n;
				const p = await plain(CAP - more, both);
				const keys = p.stores.map(lastKey);
				expect(await spliceIn(p, more + 1n)).to.equal(over(CAP + 1n));
				expect(p.stores.map(lastKey)).to.deep.equal(keys);
				expect(await spliceIn(p, more)).to.equal('started');
				expect(spliced(p)).to.deep.equal([CAP, CAP]);
			});

			it('is met by a splice of an asset channel and not passed', async () => {
				const fits = await asset(CAP - RECORD_SPLICE.delta, both);
				const child = await assetEraSplice(fits, 'to the cap');
				expect(BigInt(child.value)).to.equal(CAP);

				const r = await asset(CAP - RECORD_SPLICE.delta + 1n, both);
				const mark = r.p.link.sent.length;
				await startAssetEraSplice(r, 'over the cap');
				expect(r.p.errors[1]).to.include(over(CAP + 1n));
				expect(typesFrom(r.p, 1, mark)).to.not.include(MessageType.SPLICE_ACK);
				for (const i of [0, 1] as const)
					expect(assembledChildOf(r, i)).to.equal(undefined);
			});

			for (const from of [0, 1] as const)
				it(`is met by a switch and not passed, whose ${
					from ? 'acceptor' : 'opener'
				} starts it`, async () => {
					const p = await plain(CAP - 10_000n, both);
					expect(await switchWith(p, 10_001n, from)).to.equal(over(CAP + 1n));
					await p.settle();
					expect(p.hostLog.map((c) => c.name)).to.deep.equal([
						'conversionTerms'
					]);
					expect(await switchWith(p, 10_000n, from)).to.equal('started');
				});
		});

	// -------------------------------------------------------------------
	// A peer that does not hold it
	// -------------------------------------------------------------------

	describe('with a peer that does not hold it', () => {
		it('is held at an opening that the peer asks for, before a key is used', async () => {
			const live = pairOf([false, true]);
			expect(open(live, CAP + 1n)).to.equal(undefined);
			await live.pump();
			expect(sentIn(live, MessageType.ACCEPT_CHANNEL2)).to.equal(0);
			expect(live.nodes[1].errors).to.deep.equal([
				`open_channel2 refused: ${over(CAP + 1n)}`
			]);
			expect(lastKey(live.wallets[1].store)).to.equal(null);
			expect(live.nodes[0].node.listChannels()).to.deep.equal([]);
		});

		for (const [part, fits] of [
			[1_000n, true],
			[1_001n, false]
		] as const)
			it(`is held at the answer to our opening, whose ${part} sats ${
				fits ? 'fit' : 'do not'
			}`, async () => {
				const live = pairOf([true, false]);
				expect(open(live, CAP - 1_000n)).to.equal(undefined);
				await live.pump(
					(): boolean => sentIn(live, MessageType.ACCEPT_CHANNEL2) > 0
				);
				const answer = live.sent.at(-1)!;
				expect(answer.type).to.equal(MessageType.ACCEPT_CHANNEL2);
				const accept = decodeAcceptChannel2Message(answer.payload);
				expect(accept.fundingSatoshis).to.equal(0n);
				answer.payload = encodeAcceptChannel2Message({
					...accept,
					fundingSatoshis: part
				});
				const mark = live.sent.length;
				await live.pump(
					(): boolean =>
						live.sent.length > mark || !!live.nodes[0].errors.length
				);
				const next = live.sent.slice(mark).map((m): number => m.type);
				if (fits) expect(next).to.deep.equal([MessageType.TX_ADD_INPUT]);
				else {
					expect(next).to.not.include(MessageType.TX_ADD_INPUT);
					expect(live.nodes[0].errors.join()).to.contain(over(CAP + 1n));
				}
			});

		it('is held at a splice of a bitcoin channel that the peer asks for', async () => {
			const refused = refusedSplices();
			for (const [more, fits] of [
				[10_001n, false],
				[10_000n, true]
			] as const) {
				const p = await plain(CAP - 10_000n, [false, true]);
				expect(await spliceIn(p, more)).to.equal('started');
				expect(refused).to.deep.equal([over(CAP + 1n)]);
				expect(spliced(p)).to.deep.equal(
					fits ? [CAP, CAP] : [undefined, undefined]
				);
				expect(typesFrom(p, 1).includes(MessageType.SPLICE_ACK)).to.equal(fits);
			}
		});

		it('is held at the answer to our splice of a bitcoin channel', async () => {
			const refused = refusedSplices();
			for (const part of [1n, 0n]) {
				const p = await plain(CAP - 10_000n, [true, false]);
				p.link.hold((m): boolean => m.type === MessageType.SPLICE_ACK, true);
				expect(await spliceIn(p, 10_000n)).to.equal('started');
				const [held] = p.link.held;
				expect(held.type).to.equal(MessageType.SPLICE_ACK);
				held.payload = encodeSpliceAckMessage({
					...decodeSpliceAckMessage(held.payload),
					relativeSatoshis: part
				});
				p.link.release();
				await p.settle();
				expect(refused).to.deep.equal([over(CAP + 1n)]);
				expect(spliced(p)).to.deep.equal(
					part ? [undefined, undefined] : [CAP, CAP]
				);
			}
		});

		it('is held at a splice of an asset channel that the peer asks for, and at its answer to ours', async () => {
			for (const careful of [1, 0] as const) {
				const r = await asset(CAP - RECORD_SPLICE.delta + 1n, [
					careful === 0,
					careful === 1
				]);
				const mark = r.p.link.sent.length;
				await startAssetEraSplice(r, 'over the cap at side ' + careful);
				expect(r.p.errors[careful], 'side ' + careful).to.include(
					over(CAP + 1n)
				);
				expect(r.p.errors[1 - careful], 'the other').to.not.include(
					over(CAP + 1n)
				);
				expect(
					typesFrom(r.p, 1, mark).includes(MessageType.SPLICE_ACK),
					'an answer'
				).to.equal(careful === 0);
				for (const i of [0, 1] as const)
					expect(assembledChildOf(r, i)).to.equal(undefined);
			}
		});

		it('is held at a switch that the peer starts, before our host hears of it', async () => {
			const p = await plain(CAP - 10_000n, [false, true]);
			expect(await switchWith(p, 10_001n)).to.equal('started');
			await p.settle();
			// Its answer names the cap, which ends the switch at the peer.
			expect(abandoned(p, 0)).to.deep.equal([over(CAP + 1n)]);
			expect(p.hostLog.filter((c): boolean => c.side === 1)).to.deep.equal([]);
			expect(p.broadcasts).to.deep.equal([[], []]);
		});
	});

	// -------------------------------------------------------------------
	// A channel that holds more
	// -------------------------------------------------------------------

	describe('of a channel that holds more already', () => {
		const MORE = CAP + 200_000n;
		const rules: Rules = [true, true];

		it('lets it shrink and stay as it is, and does not let it grow', async () => {
			const p = await plain(MORE, rules);
			expect(await spliceIn(p, 1_000n)).to.equal(over(MORE + 1_000n));
			expect(await switchWith(p, 1n)).to.equal(over(MORE + 1n));
			await p.settle();
			for (const m of p.managers)
				m.setFundingProvider(spliceCoin(1_000).provider as never);
			p.managers[0].startFinalSplice(p.channelId, ERA_SPLICE_OUT);
			await p.settle();
			expect(spliced(p)).to.deep.equal([MORE - 10_500n, MORE - 10_500n]);

			const q = await plain(MORE, rules);
			expect(await switchWith(q, 0n)).to.equal('started');
		});

		it('lets it switch to an asset', async () => {
			const r = await asset(MORE, rules);
			expect(typesOf(r.p)).to.deep.equal(['asset', 'asset']);
		});
	});

	// -------------------------------------------------------------------
	// The way back to bitcoin
	// -------------------------------------------------------------------

	describe('and the way back to bitcoin', () => {
		for (const [holds, adds, from] of [
			[CAP, 1n, 0],
			[CAP - 5_000n, 5_001n, 1],
			[CAP + 200_000n, 1n, 0]
		] as const)
			it(`is open from ${holds} sats with ${adds} more, whose ${
				from ? 'acceptor' : 'opener'
			} starts it`, async () => {
				const r = await asset(holds, [true, true]);
				await switchBack(r, adds, from);
				expect(typesOf(r.p)).to.deep.equal(['plain', 'plain']);
				expect(r.p.stores.map((store) => heldBy(store, r.p.id))).to.deep.equal([
					holds + adds,
					holds + adds
				]);
				// It is a bitcoin channel now, which the cap holds again.
				expect(await switchWith(r.p, 1n, from)).to.equal(
					over(holds + adds + 1n)
				);
			});
	});

	// -------------------------------------------------------------------
	// The node's own calls, and regtest without the rules
	// -------------------------------------------------------------------

	/** Two nodes with a ready channel of `sats`, side 0 with a coin to splice in. */
	async function ready(
		sats: bigint,
		rules: Rules
	): Promise<{ live: ILiveNodes; id: Buffer }> {
		const extra = spliceCoin(300_000);
		const live = await openPlainChannel(
			s,
			{ ...RATES, fundingSatoshis: sats },
			[side(rules[0]), { ...side(rules[1]), coin: extra.coin }]
		);
		lives.push(live);
		await readyChannel(live);
		connectManagers(live, extra.provider);
		const { node } = live.nodes[0];
		Object.assign(
			(node as unknown as { fundingProvider: object }).fundingProvider,
			{
				...extra.provider,
				quoteSpliceIn: (): object => ({
					feeSats: 200n,
					maxAmountSats: 299_800n,
					spendableSats: 300_000n,
					inputCount: 1
				})
			}
		);
		return { live, id: Buffer.from(channelOf(live), 'hex') };
	}

	it("is said by the node's own splice-in and kept by its quote", async () => {
		const { live, id } = await ready(CAP - 100_000n, [true, true]);
		const { node } = live.nodes[0];
		expect(node.spliceQuote(id, 'in', 1000)).to.deep.equal({
			direction: 'in',
			feeSats: 200,
			maxAmountSats: 100_000,
			spendableSats: 300_000,
			inputCount: 1
		});
		const answer = node.spliceIn(id, 100_001n, 1000);
		expect(answer).to.deep.equal({
			ok: false,
			error: over(CAP + 1n),
			code: SpliceRefusalCode.INVALID_PARAMS
		});
		expect(node.spliceIn(id, 100_000n, 1000)).to.deep.equal({ ok: true });
		await live.pump();
		const { funded } = live.wallets[0].store
			.loadFinalSpliceAttempts(id.toString('hex'))
			.at(-1)!;
		await mineOnBoth(live, Transaction.fromHex(funded!), 7);
		expect(node.listChannels()[0].fundingSatoshis).to.equal(CAP);
		expect(node.spliceQuote(id, 'in', 1000).maxAmountSats).to.equal(0);
	});

	it('does not concern regtest without the rules', async () => {
		const none: Rules = [false, false];
		const { live, id } = await ready(CAP + 1n, none);
		expect(live.nodes.map((n) => n.errors)).to.deep.equal([[], []]);
		expect(
			live.nodes[0].node.spliceQuote(id, 'in', 1000).maxAmountSats
		).to.equal(299_800);
		expect(live.nodes[0].node.spliceIn(id, 100_000n, 1000)).to.deep.equal({
			ok: true
		});
		const p = await plain(CAP, none);
		expect(await spliceIn(p, 10_000n)).to.equal('started');
		expect(spliced(p)).to.deep.equal([CAP + 10_000n, CAP + 10_000n]);
		const q = await plain(CAP, none);
		expect(await switchWith(q, 10_000n)).to.equal('started');
		const r = await asset(CAP, none);
		const child = await assetEraSplice(r, 'over the cap');
		expect(BigInt(child.value)).to.equal(CAP + RECORD_SPLICE.delta);
	});
});
