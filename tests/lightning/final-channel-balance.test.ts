/**
 * An open plain final channel holds bitcoin of the wallet as an ordinary
 * channel does. The node keeps it apart from the ordinary ones, and the
 * balance left it out: `GET /balance` said that nothing was on Lightning.
 *
 * Each step here reads every figure of `GET /balance`, and the figures of
 * `GET /info` for channels that close or failed, as the daemon makes them
 * from the node: each sat of the channel is in one of them.
 */
import { expect } from 'chai';
import { address, networks, payments, Transaction } from 'bitcoinjs-lib';
import { BeignetNode } from '../../src/cli/beignet-node';
import type { ChannelManager } from '../../src/lightning/channel/channel-manager';
import { ChannelState } from '../../src/lightning/channel/types';
import { getPublicKey } from '../../src/lightning/crypto/ecdh';
import { sha256 } from '../../src/lightning/crypto/provider';
import { LightningNode } from '../../src/lightning/node/lightning-node';
import type { FinalFundingWitnessSigner } from '../../src/lightning/storage/final-opening-funding';
import { scratch, type Scratch } from './helpers/channel-type-pairs';
import { fundingPair, startFunding } from './helpers/conversion-funding';
import {
	adoptBoth,
	convertAgain,
	ERA_SPLICE_OUT,
	fundEraSplice,
	lockRun,
	lockRunOf,
	lockSide,
	mineChild,
	remine,
	settleLong
} from './helpers/conversion-lock';
import {
	conversionInit,
	STUB_COIN,
	type IConversionPair,
	type IWireMessage
} from './helpers/conversion-managers';
import {
	channelOf,
	openPlainChannel,
	type ILiveNodes
} from './helpers/final-life';
import { walletSigner } from './helpers/final-update-pair';

/** What the wallet has on chain, whatever its channels do. */
const ONCHAIN = 25_000;

/** Where the sides' closes pay: the wallet's addresses. */
const SCRIPTS = [0x11, 0x22].map(
	(byte): Buffer =>
		Buffer.concat([Buffer.from('0014', 'hex'), Buffer.alloc(20, byte)])
);

type Figures = Record<string, number>;
/** What a node lists its channel as, and where it counts it. */
type Step = [state: string, figures: Figures];

/**
 * What the daemon says of `node`: every figure of `GET /balance` but the
 * on-chain one, and the two of `GET /info` that it lacks. Those of 0 are left
 * out. The total and `lightningBalanceSats` are checked on the way.
 */
function figuresOf(node: LightningNode): Figures {
	const own = SCRIPTS.map((script, index) => [
		index,
		{ address: address.fromOutputScript(script, networks.regtest) }
	]);
	const daemon = Object.assign(Object.create(BeignetNode.prototype), {
		node,
		wallet: {
			getBalance: (): number => ONCHAIN,
			transactions: {},
			data: {
				addresses: { p2wpkh: Object.fromEntries(own) },
				changeAddresses: {}
			}
		}
	});
	const { onchain, total, ...figures } = daemon.getBalance();
	expect(onchain).to.equal(ONCHAIN);
	expect(total).to.equal(ONCHAIN + figures.lightning);
	expect(daemon.getLightningBalanceSats()).to.equal(figures.lightning);
	return Object.fromEntries(
		Object.entries<number>({
			...figures,
			pendingCloseBalanceSats: daemon.getPendingCloseBalanceSats(),
			erroredBalanceSats: daemon.getErroredBalanceSats()
		}).filter(([, sats]): boolean => sats !== 0)
	);
}

const stepOf = (node: LightningNode): Step => [
	node.listChannels()[0].state,
	figuresOf(node)
];

/** The steps of both sides, read at each `look` and kept when they changed. */
class Trail {
	private steps: Step[][] = [[], []];

	constructor(private readonly nodes: () => LightningNode[]) {}

	look = (): void => {
		for (const [i, node] of this.nodes().entries()) {
			const step = stepOf(node);
			const last = this.steps[i].at(-1);
			if (JSON.stringify(last) !== JSON.stringify(step))
				this.steps[i].push(step);
		}
	};

	/** What each side went through since the last call. */
	seen(): Step[][] {
		this.look();
		const { steps } = this;
		this.steps = [[], []];
		return steps;
	}
}

/** The figures of some steps, each change once. */
const figuresIn = (steps: Step[]): Figures[] =>
	steps
		.map(([, figures]): Figures => figures)
		.filter(
			(figures, n, all): boolean =>
				JSON.stringify(figures) !== JSON.stringify(all[n - 1])
		);

describe('A plain final channel in the balance', function () {
	this.timeout(120_000);
	let s: Scratch;
	const lives: ILiveNodes[] = [];
	before((): void => {
		conversionInit();
	});
	beforeEach((): void => {
		s = scratch('final-balance-');
	});
	afterEach((): void => {
		STUB_COIN.salt = '';
		for (const live of lives.splice(0)) live.close();
		s.release();
	});

	describe('between two nodes', () => {
		interface IWatched {
			live: ILiveNodes;
			id: string;
			trail: Trail;
			node(side: 0 | 1): LightningNode;
			/** Deliver what is on the wire, and look at each message. */
			pump(): Promise<void>;
		}
		async function opened(): Promise<IWatched> {
			const live = await openPlainChannel(s);
			lives.push(live);
			const trail = new Trail(() => live.nodes.map(({ node }) => node));
			return {
				live,
				id: channelOf(live),
				trail,
				node: (side): LightningNode => live.nodes[side].node,
				pump: (): Promise<void> =>
					live.pump((): boolean => {
						trail.look();
						return false;
					})
			};
		}
		const fundingOf = ({ live, id }: IWatched): Transaction =>
			Transaction.fromHex(
				live.wallets[0].store.loadFinalOpening(id)!.fundingTxHex
			);
		/** The funding gets its depth on this side's chain. */
		async function confirmAt(w: IWatched, side: 0 | 1): Promise<void> {
			await w.node(side).startChainWatcher();
			for (let n = 0; n < 7; n++) {
				w.live.chains[side].mine(n ? undefined : fundingOf(w));
				await w.pump();
			}
		}
		async function openedAndReady(): Promise<IWatched> {
			const w = await opened();
			await confirmAt(w, 0);
			await confirmAt(w, 1);
			return w;
		}
		const connection = (
			{ live }: IWatched,
			step: 'handlePeerDisconnected' | 'handlePeerReconnected'
		): void => {
			for (const [i, { node }] of live.nodes.entries())
				node.getChannelManager()[step](live.nodes[1 - i].node.getNodeId());
		};

		it('counts once it is open, its peer there or away, and until it closes', async () => {
			const w = await openedAndReady();
			expect(w.trail.seen()).to.deep.equal([
				[
					[ChannelState.AWAITING_FUNDING_CONFIRMED, {}],
					[ChannelState.AWAITING_CHANNEL_READY, {}],
					[ChannelState.NORMAL, { lightning: 400_000 }]
				],
				[
					[ChannelState.AWAITING_FUNDING_CONFIRMED, {}],
					[ChannelState.NORMAL, {}]
				]
			]);
			const [local, remote] = [400_000_000n, 0n];
			expect(w.live.nodes.map(({ node }) => node.getBalance())).to.deep.equal([
				{
					localBalanceMsat: local,
					remoteBalanceMsat: remote,
					unsettledBalanceMsat: 0n
				},
				{
					localBalanceMsat: remote,
					remoteBalanceMsat: local,
					unsettledBalanceMsat: 0n
				}
			]);

			connection(w, 'handlePeerDisconnected');
			expect(stepOf(w.node(0))).to.deep.equal([
				ChannelState.AWAITING_REESTABLISH,
				{ lightning: 400_000 }
			]);
			connection(w, 'handlePeerReconnected');
			await w.pump();
			expect(w.trail.seen()[0].at(-1)).to.deep.equal([
				ChannelState.NORMAL,
				{ lightning: 400_000 }
			]);

			expect(
				w.node(0).closeChannel(Buffer.from(w.id, 'hex'), SCRIPTS[0])
			).to.include({ ok: true });
			await w.pump();
			expect(w.trail.seen()[0]).to.deep.equal([
				[ChannelState.SHUTTING_DOWN, { pendingCloseBalanceSats: 400_000 }],
				[
					ChannelState.NEGOTIATING_CLOSING,
					{ pendingCloseBalanceSats: 400_000 }
				],
				// Less the fee, until the wallet has heard of the close.
				[ChannelState.CLOSED, { pendingCloseBalanceSats: 399_326 }]
			]);
		});

		it('counts a payment under way as unsettled at both sides, and where it ends once it is settled', async () => {
			const w = await openedAndReady();
			w.trail.seen();
			const preimage = Buffer.alloc(32, 7);
			const paymentHash = sha256(preimage);
			const { bolt11 } = w.node(1).createInvoice({
				amountMsat: 100_000_000n,
				description: 'under way',
				hold: true,
				paymentHash
			});
			w.node(0).sendPayment(bolt11);
			await w.pump();
			const underWay = [
				{ lightning: 300_000, unsettledSats: 100_000 },
				{ unsettledSats: 100_000 }
			];
			expect(w.trail.seen().map(figuresIn)).to.deep.equal([
				[{ lightning: 400_000 }, underWay[0]],
				[{}, underWay[1]]
			]);
			connection(w, 'handlePeerDisconnected');
			await w.pump();
			connection(w, 'handlePeerReconnected');
			await w.pump();
			expect(w.trail.seen().map(figuresIn)).to.deep.equal([
				[underWay[0]],
				[underWay[1]]
			]);
			expect(w.node(1).settleHeldHtlc(paymentHash, preimage)).to.equal(true);
			await w.pump();
			expect(w.trail.seen().map(figuresIn)).to.deep.equal([
				[underWay[0], { lightning: 300_000 }],
				[underWay[1], { lightning: 100_000 }]
			]);
		});

		it('leaves the balance for the closing figure at a force close', async () => {
			const w = await openedAndReady();
			expect(
				w.node(0).forceCloseChannel(Buffer.from(w.id, 'hex'), SCRIPTS[0])
			).to.include({ ok: true });
			expect(stepOf(w.node(0))).to.deep.equal([
				ChannelState.FORCE_CLOSED,
				{ pendingCloseBalanceSats: 400_000 }
			]);
		});

		it('counts after a restart too, before the chain has shown its funding again', async () => {
			const w = await openedAndReady();
			w.live.restart(0);
			w.trail.seen();
			await confirmAt(w, 0);
			expect(w.trail.seen()[0]).to.deep.equal([
				[ChannelState.AWAITING_FUNDING_CONFIRMED, { lightning: 400_000 }],
				[ChannelState.AWAITING_REESTABLISH, { lightning: 400_000 }]
			]);
		});

		it('does not count when the wallet has no ledger of it', async () => {
			// As in a wallet that only opens final channels and makes no updates:
			// the list has what the opening put in, whatever became of it.
			const w = await openedAndReady();
			Object.assign(w.node(0).getChannelManager(), {
				finalUpdateStatus: (): null => null
			});
			expect(stepOf(w.node(0))).to.deep.equal([ChannelState.CHANNEL_READY, {}]);
			expect(w.node(0).listChannels()[0].localBalanceMsat).to.equal(
				400_000_000n
			);
		});
	});

	describe('through a switch', () => {
		const built = (m: ChannelManager, i: 0 | 1): void =>
			m.setMonitorDestinationScript(SCRIPTS[i]);
		/** A node over each manager of the pair, which has none of its own. */
		const nodesOf = (p: IConversionPair): LightningNode[] =>
			p.managers.map((channelManager) =>
				Object.assign(Object.create(LightningNode.prototype), {
					channelManager,
					_lastCloseBroadcast: new Map()
				})
			);
		/** Look at each message that either side sends from here on. */
		function followed(p: IConversionPair): Trail {
			const trail = new Trail(() => nodesOf(p));
			p.link.taps.push(trail.look);
			return trail;
		}
		const both = (p: IConversionPair): Figures[] => nodesOf(p).map(figuresOf);

		it('to an asset and back is in one figure at each message: bitcoin until the lock, the asset until the lock of the way back', async () => {
			const p = await fundingPair(s, 'plain', { built });
			const trail = followed(p);
			// A host is asked once its side has locked, and may take its time.
			for (const host of p.hosts) host.lockConfirm = trail.look;
			await startFunding(p);
			const r = await lockRunOf(p);
			await adoptBoth(r);
			expect(trail.seen().map(figuresIn)).to.deep.equal([
				[{ lightning: 90_000 }, { assetChannelSats: 90_000 }],
				[{ lightning: 50_000 }, { assetChannelSats: 50_000 }]
			]);

			const { r2 } = await convertAgain(r, ' back');
			await adoptBoth(r2);
			// Side 0 paid the fee.
			expect(trail.seen().map(figuresIn)).to.deep.equal([
				[{ assetChannelSats: 90_000 }, { lightning: 87_200 }],
				[{ assetChannelSats: 50_000 }, { lightning: 50_000 }]
			]);

			expect(
				p.managers[0].initiateShutdown(p.channelId, SCRIPTS[0])
			).to.include({ ok: true });
			await settleLong(p);
			// Also once it is closed, which no server has heard of here.
			expect(figuresIn(trail.seen()[0])).to.deep.equal([
				{ pendingCloseBalanceSats: 87_200 }
			]);
		});

		it('is not taken for a channel opened with an asset, which counts once its funding is out', async () => {
			const p = await fundingPair(s, 'asset', { built });
			expect(both(p), 'not watched yet').to.deep.equal([{}, {}]);
			for (const m of p.managers) m.restoreFinalOpeningBroadcasts();
			expect(both(p), 'not seen yet').to.deep.equal([{}, {}]);
			for (const m of p.managers)
				m.observeAssetOpeningAnchor(p.id, true, undefined, 100);
			expect(both(p), 'in a block').to.deep.equal([
				{ assetChannelSats: 90_000 },
				{ assetChannelSats: 50_000 }
			]);
		});

		it('that the chain took back is errored, not on Lightning', async () => {
			const r = await lockRun(s, 'asset');
			await adoptBoth(r);
			const { lightning } = both(r.p)[r.K];
			expect(lightning).to.be.above(0);
			remine(r);
			expect(await lockSide(r, r.K)).to.equal('ok');
			expect(stepOf(nodesOf(r.p)[r.K])).to.deep.equal([
				ChannelState.ERRORED,
				{ erroredBalanceSats: lightning }
			]);
		});

		it('back to bitcoin counts a splice at the lower of its two balances until it locks', async () => {
			const r = await lockRun(s, 'asset');
			await adoptBoth(r);
			const [{ lightning }] = both(r.p);
			const key = Buffer.alloc(32, 7);
			const coin = new Transaction();
			coin.addInput(Buffer.alloc(32, 3), 0);
			coin.addOutput(
				payments.p2wpkh({ pubkey: getPublicKey(key) }).output!,
				10_500
			);
			// The bench's wallet leaves its inputs unsigned.
			const [wallet] = r.p.managers;
			const { setFundingProvider } = wallet;
			wallet.setFundingProvider = (provider): void =>
				setFundingProvider.call(wallet, {
					...provider!,
					resolveFinalSpliceInputs:
						async (): Promise<FinalFundingWitnessSigner> =>
						(tx, indices, prevouts) =>
							indices.flatMap((n) =>
								walletSigner(key, n, [])(tx, [n], prevouts)
							)
				});
			const into = await fundEraSplice(r, 'in', {
				...ERA_SPLICE_OUT,
				localDelta: '10000',
				inputs: [{ prevTxHex: coin.toHex(), vout: 0, sequence: 0xfffffffd }],
				outputs: []
			});
			expect(both(r.p)[0], 'before its lock').to.deep.equal({ lightning });

			// Side 0 at each message: at its own as it sends them, at the peer's
			// as they arrive. None is held.
			const at: Record<string, Step> = {};
			const look = ({ from, name }: IWireMessage): void => {
				at[`${from} ${name}`] ??= stepOf(nodesOf(r.p)[0]);
			};
			r.p.link.taps.push((m): void => {
				if (m.from === 0) look(m);
			});
			r.p.link.hold((m): boolean => {
				if (m.from === 1) look(m);
				return false;
			});
			await mineChild(r, into);
			const more = { lightning: lightning + 10_000 };
			expect(both(r.p)[0]).to.deep.equal(more);
			// Its lock is one of the moments when the list has an open channel
			// wait for its funding.
			expect(at['0 SPLICE_LOCKED']).to.deep.equal([
				ChannelState.AWAITING_FUNDING_CONFIRMED,
				{ lightning }
			]);

			const out = await fundEraSplice(r, 'out', ERA_SPLICE_OUT);
			const less = { lightning: lightning - 500 };
			// No payment starts while the two agree on it.
			expect(at['0 COMMITMENT_SIGNED']).to.deep.equal([
				ChannelState.CHANNEL_READY,
				more
			]);
			expect(at['1 TX_SIGNATURES']).to.deep.equal([
				ChannelState.CHANNEL_READY,
				more
			]);
			// From here on the peer can publish it, and the wallet have its output.
			expect(at['0 TX_SIGNATURES']).to.deep.equal([
				ChannelState.CHANNEL_READY,
				less
			]);
			expect(both(r.p)[0], 'before its lock').to.deep.equal(less);
			await mineChild(r, out);
			expect(both(r.p)[0]).to.deep.equal(less);
		});
	});
});
