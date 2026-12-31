/**
 * The channels that a final wallet does not open, whichever side asks.
 *
 * Without a host for asset channels, a conversion wallet under mainnet's rules
 * opens a plain final channel only with a peer that its operator names, and
 * through the bits of the channel's own type (81 and 61). Once open, a channel
 * does not need the list: one is followed here from its opening to its end, on
 * regtest under the rules and on mainnet with the gate opened by the test,
 * over a fake chain that judges every spend. A wallet with a host goes by bit
 * 463, as before, and so does one on regtest without the rules.
 *
 * On mainnet no channel opens with an asset in it. One with bitcoin in it can
 * switch to an asset. Regtest opens both, under the rules too.
 */
import { expect } from 'chai';
import { Transaction } from 'bitcoinjs-lib';
import {
	AUXILIARY_CHANNEL_DUST_LIMIT,
	MAX_AUXILIARY_HTLCS_PER_PARTY
} from '../../src/lightning/channel/auxiliary';
import { ChannelState } from '../../src/lightning/channel/types';
import { Feature, FeatureFlags } from '../../src/lightning/features/flags';
import {
	decodeAcceptChannel2Message,
	decodeOpenChannel2Message
} from '../../src/lightning/message/dual-funding';
import { MessageType } from '../../src/lightning/message/types';
import {
	InvalidChannelOpenError,
	PaymentStatus
} from '../../src/lightning/node/types';
import { announce, finalTestNode } from './helpers/asset-conversion-node';
import { scratch, type Scratch } from './helpers/channel-type-pairs';
import { conversionInit } from './helpers/conversion-managers';
import {
	assetNodes,
	channelOf,
	connectManagers,
	mineOnBoth,
	openPlainChannel,
	plainNodes,
	readyChannel,
	spliceCoin,
	withoutOpeningLimits,
	type ILifeSide,
	type ILiveNodes
} from './helpers/final-life';
import {
	enterNetwork,
	FIXTURE_NETWORKS,
	type FixtureNetworkName
} from './helpers/final-network';
import { SetEstimate } from './helpers/final-rates';

const NAMES = Object.keys(FIXTURE_NETWORKS) as FixtureNetworkName[];
const NOBODY = '02' + 'ab'.repeat(32);
const named = (other: string): string[] => [NOBODY, other];
const notNamed = (): string[] => [NOBODY];
const none = (): string[] => [];

const NOT_NAMED =
	'Without an extension for asset channels, this wallet opens a final channel only with a peer that its finalChannelPeers names';
const NEEDS_PLAIN_BITS =
	'Final Taproot opening requires the enrolled original and negotiated channel type, simple close, shutdown anysegwit, dual funding and final Taproot';
const NEEDS_CONVERSION_BIT =
	'Final Taproot opening of a conversion wallet requires the enrolled original and negotiated asset conversion (bit 463), channel type, shutdown anysegwit and dual funding';

const RATES = { fundingFeeratePerkw: 1000, commitmentFeeratePerkw: 1000 };

describe('Plain final channels without a host', function () {
	this.timeout(120_000);
	let s: Scratch;
	const lives: ILiveNodes[] = [];
	before((): void => {
		conversionInit();
	});
	beforeEach((): void => {
		s = scratch('final-peers-');
	});
	afterEach((): void => {
		for (const live of lives.splice(0)) live.close();
		s.release();
	});

	/** Under mainnet's rules: always on mainnet, on regtest where a test turns them on. */
	const hostless = (
		network: FixtureNetworkName,
		peers: ILifeSide['peers'],
		more: ILifeSide = {}
	): ILifeSide => ({
		rules: network === 'regtest',
		feeEstimator: new SetEstimate(4),
		peers,
		...more
	});
	const between = (a: ILifeSide, b: ILifeSide): ILiveNodes => {
		const live = plainNodes(s, [a, b]);
		lives.push(live);
		return live;
	};
	/** Side 0 asks for a channel. What it answers at once, or undefined. */
	const ask = async (live: ILiveNodes): Promise<string | undefined> => {
		try {
			live.nodes[0].node.openChannelV2(live.nodes[1].node.getNodeId(), {
				fundingSatoshis: 400_000n,
				...RATES,
				finalTaproot: true
			});
		} catch (error) {
			expect(live.sent, 'messages').to.deep.equal([]);
			return (error as Error).message;
		}
		await live.pump();
		return undefined;
	};
	const sent = (live: ILiveNodes, type: MessageType): Buffer[] =>
		live.sent.filter((m) => m.type === type).map((m) => m.payload);
	/** The last index a wallet took a channel's keys at, null before its first. */
	const lastKey = (live: ILiveNodes, i: 0 | 1): string | null =>
		live.wallets[i].store.loadMetadata('channel_key_index_allocated');
	const bits = (live: ILiveNodes, i: 0 | 1): boolean[] =>
		[
			Feature.OPTION_SIMPLE_TAPROOT,
			Feature.SIMPLE_CLOSE,
			Feature.OPTION_ASSET_CONVERSION
		].map((bit): boolean =>
			live.nodes[i].node.getLocalFeatures().hasFeature(bit)
		);

	for (const network of NAMES)
		describe(`on ${network} under mainnet's rules`, () => {
			beforeEach((): void => {
				s.closing(enterNetwork(network));
			});

			it('are told of by bit 81 only while a peer is named', () => {
				const live = between(
					hostless(network, none),
					hostless(network, notNamed)
				);
				expect(bits(live, 0)).to.deep.equal([false, true, false]);
				expect(bits(live, 1)).to.deep.equal([true, true, false]);
				// A caller's own feature set cannot tell of them either.
				const features = FeatureFlags.fromBuffer(
					live.nodes[1].node.getLocalFeatures().toBuffer()
				);
				for (const [i, list] of [none(), notNamed()].entries()) {
					const { node, close } = finalTestNode(6, {
						wallet: { ...live.wallets[i], db: live.wallets[i].store },
						withoutAssets: true,
						finalChannelPeers: list,
						localFeatures: FeatureFlags.fromBuffer(features.toBuffer())
					});
					expect(
						node.getLocalFeatures().hasFeature(Feature.OPTION_SIMPLE_TAPROOT)
					).to.equal(i === 1);
					close();
				}
			});

			it('are opened with a named peer that names us, with the limits that a switch needs later', async () => {
				const live = between(
					hostless(network, named),
					hostless(network, (other) => named(other.toUpperCase()))
				);
				expect(await ask(live)).to.equal(undefined);
				const open = decodeOpenChannel2Message(
					sent(live, MessageType.OPEN_CHANNEL2)[0]
				);
				const accept = decodeAcceptChannel2Message(
					sent(live, MessageType.ACCEPT_CHANNEL2)[0]
				);
				for (const limits of [open, accept]) {
					expect(limits.dustLimitSatoshis).to.equal(
						AUXILIARY_CHANNEL_DUST_LIMIT
					);
					expect(limits.maxAcceptedHtlcs).to.equal(
						MAX_AUXILIARY_HTLCS_PER_PARTY
					);
				}
				expect(live.nodes.map((n) => n.errors)).to.deep.equal([[], []]);
				for (const { store } of live.wallets)
					expect(store.loadFinalOpening(channelOf(live))).to.not.equal(null);
			});

			for (const [who, list] of [
				['names nobody', none],
				['names another peer', notNamed]
			] as const) {
				it(`are not opened by a wallet that ${who}`, async () => {
					const live = between(
						hostless(network, list),
						hostless(network, named)
					);
					expect(await ask(live)).to.equal(NOT_NAMED);
					expect(lastKey(live, 0)).to.equal(null);
				});

				it(`are not accepted by a wallet that ${who}, whatever its peer believes`, async () => {
					const live = between(
						hostless(network, named),
						hostless(network, list)
					);
					if (list === none) {
						// It does not say that it takes them, so its peer does not ask.
						expect(await ask(live)).to.equal(NEEDS_PLAIN_BITS);
						const other = live.nodes[0].node.getLocalFeatures();
						announce(
							live.nodes[0].node,
							FeatureFlags.fromBuffer(other.toBuffer())
						);
					}
					expect(await ask(live)).to.equal(undefined);
					expect(sent(live, MessageType.OPEN_CHANNEL2)).to.have.length(1);
					expect(sent(live, MessageType.ACCEPT_CHANNEL2)).to.deep.equal([]);
					expect(live.nodes[1].errors).to.deep.equal([
						`open_channel2 refused: ${NOT_NAMED}`
					]);
					expect(lastKey(live, 1)).to.equal(null);
					expect(live.nodes[0].node.listChannels()).to.deep.equal([]);
				});
			}

			it('are not opened between a wallet with a host and one without, by either', async () => {
				const hosted = { ...hostless(network, undefined) };
				const live = between(hosted, hostless(network, named));
				expect(bits(live, 0)).to.deep.equal([false, false, true]);
				expect(await ask(live)).to.equal(NEEDS_CONVERSION_BIT);
				const back = between(hostless(network, named), hosted);
				expect(await ask(back)).to.equal(NEEDS_PLAIN_BITS);
			});

			it('do not concern a wallet with a host, which opens with any peer that has one', async () => {
				const live = between(
					hostless(network, undefined),
					hostless(network, undefined)
				);
				expect(await ask(live)).to.equal(undefined);
				expect(live.nodes.map((n) => n.errors)).to.deep.equal([[], []]);
				expect(sent(live, MessageType.ACCEPT_CHANNEL2)).to.have.length(1);
			});

			for (const [message, answer, openWith] of [
				[
					MessageType.OPEN_CHANNEL,
					MessageType.ACCEPT_CHANNEL,
					(live): void => {
						const [a, b] = live.nodes;
						a.node.openChannel(b.node.getNodeId(), 5_000_000n, undefined, 4);
					}
				],
				[
					MessageType.OPEN_CHANNEL2,
					MessageType.ACCEPT_CHANNEL2,
					(live): void => {
						const [a, b] = live.nodes;
						a.node.openChannelV2(b.node.getNodeId(), {
							fundingSatoshis: 5_000_000n,
							...RATES
						});
					}
				]
			] as Array<[MessageType, MessageType, (live: ILiveNodes) => void]>)
				it(`are all that is limited: an ordinary channel opens with a peer that nobody names, above the cap too, by ${MessageType[message]}`, async () => {
					const live = between(
						hostless(network, none, { funds: 10_000_000 }),
						hostless(network, none)
					);
					openWith(live);
					// To the answer: the fixture's wallet funds final channels only.
					await live.pump((): boolean => sent(live, answer).length > 0);
					expect(sent(live, message)).to.have.length(1);
					expect(sent(live, answer)).to.have.length(1);
					expect(live.nodes.map((n) => n.errors)).to.deep.equal([[], []]);
					for (const { node } of live.nodes)
						expect(node.listChannels()[0].fundingSatoshis).to.equal(5_000_000n);
				});

			/** A payment of an invoice of the other side, to its end. */
			const pay = async (
				live: ILiveNodes,
				from: 0 | 1,
				sats: number
			): Promise<void> => {
				const payer = live.nodes[from].node;
				const { bolt11 } = live.nodes[1 - from].node.createInvoice({
					amountMsat: BigInt(sats) * 1000n,
					description: 'without a host'
				});
				const { paymentHash } = payer.sendPayment(bolt11);
				await live.pump();
				expect(payer.getPayment(paymentHash)?.status).to.equal(
					PaymentStatus.COMPLETED
				);
			};
			const balances = (live: ILiveNodes): bigint[] =>
				live.nodes.map(
					({ node }) => node.listChannels()[0].localBalanceMsat / 1000n
				);
			const SCRIPTS = [0x31, 0x32].map(
				(byte): Buffer =>
					Buffer.concat([Buffer.from('0014', 'hex'), Buffer.alloc(20, byte)])
			);

			const extra = spliceCoin(150_000);
			/** A ready channel with 300,000 sats at side 0 and 100,000 at side 1, whose lists the returned call empties. */
			async function lived(): Promise<{ live: ILiveNodes; empty: () => void }> {
				let list = named;
				const side = (): ILifeSide => hostless(network, (other) => list(other));
				const live = await openPlainChannel(s, RATES, [
					side(),
					{ ...side(), coin: extra.coin }
				]);
				lives.push(live);
				await readyChannel(live);
				await pay(live, 0, 120_000);
				await pay(live, 1, 20_000);
				expect(balances(live)).to.deep.equal([300_000n, 100_000n]);
				return {
					live,
					empty: (): void => {
						list = none;
					}
				};
			}
			/** Both sides start again from their files, over chains that have `fundings`, and find each other. */
			async function startAgain(
				live: ILiveNodes,
				...fundings: Transaction[]
			): Promise<void> {
				live.restart(0);
				live.restart(1);
				connectManagers(live);
				for (const chain of live.chains) {
					chain.advance(20);
					for (const tx of fundings) chain.mine(tx);
					chain.advance(6);
				}
				for (const { node } of live.nodes) await node.startChainWatcher();
				await mineOnBoth(live);
				live.reconnect();
				await live.pump();
				expect(
					live.nodes.map(({ node }) => node.listChannels()[0].state)
				).to.deep.equal([ChannelState.NORMAL, ChannelState.NORMAL]);
			}
			/** The channel's opening, signed, from the chain it is confirmed on. */
			const openingOf = (live: ILiveNodes): Transaction =>
				live.chains[0].transaction(
					Transaction.fromHex(
						live.wallets[0].store.loadFinalOpening(channelOf(live))!
							.fundingTxHex
					).getId()
				)!;
			const quiet = (live: ILiveNodes): void => {
				expect(
					live.nodes.map((n): string[] => n.errors),
					'errors of either node'
				).to.deep.equal([[], []]);
				expect(
					live.backends.map((b): object[] => b.refused),
					'what the chains refused'
				).to.deep.equal([[], []]);
			};

			it('pay both ways, are spliced, restarted with an empty list, and closed together', async () => {
				const { live, empty } = await lived();
				const id = Buffer.from(channelOf(live), 'hex');

				// 100,000 sats more, from a coin of side 0's wallet.
				connectManagers(live, extra.provider);
				Object.assign(
					(live.nodes[0].node as unknown as { fundingProvider: object })
						.fundingProvider,
					extra.provider
				);
				expect(live.nodes[0].node.spliceIn(id, 100_000n, 1000)).to.deep.equal({
					ok: true
				});
				await live.pump();
				const { funded } = live.wallets[0].store
					.loadFinalSpliceAttempts(id.toString('hex'))
					.at(-1)!;
				const spliced = Transaction.fromHex(funded!);
				await mineOnBoth(live, spliced, 7);
				expect(balances(live)).to.deep.equal([400_000n, 100_000n]);
				await pay(live, 1, 1_000);
				quiet(live);

				empty();
				await startAgain(live, openingOf(live), spliced);
				expect(bits(live, 0)[0], 'bit 81').to.equal(false);
				await pay(live, 0, 2_000);
				await pay(live, 1, 1_000);
				expect(balances(live)).to.deep.equal([400_000n, 100_000n]);

				expect(live.nodes[0].node.closeChannel(id, SCRIPTS[0])).to.include({
					ok: true
				});
				await live.pump();
				expect(
					live.nodes.map(({ node }) => node.listChannels()[0].state)
				).to.deep.equal([ChannelState.CLOSED, ChannelState.CLOSED]);
				quiet(live);
			});

			it('are left by one side alone, with an empty list too, and pay both', async () => {
				const { live, empty } = await lived();
				const id = Buffer.from(channelOf(live), 'hex');
				empty();
				await startAgain(live, openingOf(live));
				for (const [i, { node }] of live.nodes.entries())
					node.setSweepDestinationScript(SCRIPTS[i]);
				expect(live.nodes[0].node.forceCloseChannel(id, SCRIPTS[0])).to.include(
					{ ok: true }
				);
				const [{ exit }] = live.wallets[0].store.loadFinalFundingExits(
					id.toString('hex')
				);
				await mineOnBoth(live, Transaction.fromBuffer(exit));
				for (let n = 0; n < 4; n++) {
					for (const chain of live.chains) chain.advance(144);
					await live.pump();
				}
				// What each side's claims pay it, less their fees, on its own chain.
				const paid = ([0, 1] as const).map((i): number =>
					[...live.chains[i].confirmed.values()]
						.flatMap(({ tx }) => tx.outs)
						.filter((out): boolean => out.script.equals(SCRIPTS[i]))
						.reduce((sum, out): number => sum + out.value, 0)
				);
				expect(paid[0], 'side 0').to.be.within(297_000, 300_000);
				expect(paid[1], 'side 1').to.be.within(98_000, 100_000);
				quiet(live);
			});
		});

	it('on regtest without the rules go by bit 463 as before, whomever the list names', async () => {
		for (const list of [undefined, none, named]) {
			const side = (): ILifeSide => ({ peers: list ?? none });
			const live = between(side(), side());
			expect(bits(live, 0)).to.deep.equal([true, true, false]);
			expect(await ask(live)).to.equal(NEEDS_CONVERSION_BIT);
		}
	});
});

describe('A channel opened with an asset in it', function () {
	this.timeout(60_000);
	const REFUSED =
		'On mainnet no channel opens with an asset in it: open one with bitcoin and switch it';
	let s: Scratch;
	const lives: ILiveNodes[] = [];
	before((): void => {
		conversionInit();
	});
	beforeEach((): void => {
		s = scratch('final-asset-opening-');
	});
	afterEach((): void => {
		for (const live of lives.splice(0)) live.close();
		s.release();
	});
	const between = (side?: ILifeSide): ILiveNodes => {
		const live = assetNodes(s, side);
		lives.push(live);
		return live;
	};
	const ask = (live: ILiveNodes): void => {
		live.nodes[0].node.openChannelV2(live.nodes[1].node.getNodeId(), {
			fundingSatoshis: 400_000n,
			...RATES,
			dualFundedAssets: true
		});
	};
	const untouched = (live: ILiveNodes, i: 0 | 1): void => {
		const { store } = live.wallets[i];
		expect(store.loadMetadata('channel_key_index_allocated')).to.equal(null);
		expect(store.loadFinalOpenings()).to.deep.equal([]);
		expect(live.nodes[i].node.listChannels()).to.deep.equal([]);
	};

	it('is refused on mainnet to the caller, before a message or a key', () => {
		s.closing(enterNetwork('mainnet'));
		const live = between();
		expect(() => ask(live)).to.throw(InvalidChannelOpenError, REFUSED);
		expect(live.sent).to.deep.equal([]);
		untouched(live, 0);
	});

	it('is refused on mainnet to a peer that asks, before a key', async () => {
		s.closing(enterNetwork('mainnet'));
		const live = between();
		withoutOpeningLimits(live, 0);
		ask(live);
		await live.pump();
		expect(live.sent.map((m): number => m.type)).to.deep.equal([
			MessageType.OPEN_CHANNEL2,
			MessageType.ERROR
		]);
		expect(live.nodes[1].errors).to.deep.equal([
			`open_channel2 refused: ${REFUSED}`
		]);
		untouched(live, 1);
	});

	for (const rules of [false, true])
		it(`opens on regtest ${
			rules ? 'under' : 'without'
		} the rules`, async () => {
			const live = between({ rules, feeEstimator: new SetEstimate(4) });
			ask(live);
			await live.pump();
			expect(live.nodes.map((n) => n.errors)).to.deep.equal([[], []]);
			for (const { store } of live.wallets)
				expect(store.loadFinalOpenings()).to.have.length(1);
		});
});
