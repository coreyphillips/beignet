/**
 * A plain final splice while a chain server has no answer about its inputs.
 * What the peer has signed for release is never given up for that: the server
 * is asked again at each block and at each connection. An answer decides.
 *
 * The side that did not start the splice signs for release first.
 */
import { expect } from 'chai';
import { Transaction } from 'bitcoinjs-lib';
import type {
	FinalSplicePlan,
	ISpliceSignatureRequest
} from '../../src/lightning/channel/final-splice-session';
import { lastSpliceWire } from '../../src/lightning/channel/final-splice-transcript';
import { ChannelState } from '../../src/lightning/channel/types';
import { decodeTxAbortMessage } from '../../src/lightning/message/interactive-tx';
import { MessageType } from '../../src/lightning/message/types';
import { FinalUpdateProtocolError } from '../../src/lightning/storage/final-update-signing';
import { scratch, type Scratch } from './helpers/channel-type-pairs';
import { sentOf } from './helpers/close-messages';
import {
	activeOf,
	confirmFunding,
	ERA_SPLICE_OUT,
	fundEraSplice,
	setEraProvider
} from './helpers/conversion-lock';
import {
	conversionInit,
	PAIR_HEIGHT,
	stubCoinScript,
	stubCoinWitnesses
} from './helpers/conversion-managers';
import { settleLong } from './helpers/conversion-two-exits';
import {
	connectBeforeDepth,
	expectAgreed,
	payBothWays,
	ratedPair,
	reportDepth,
	rowOf,
	type IRatedPair
} from './helpers/final-rates';
import { exitWorld } from './helpers/final-exit-world';
import { plainWire } from './helpers/final-plain-wire';
import { attemptOf, expectSame, startSplice } from './helpers/final-splice-cut';
import { spliceCoin } from './helpers/record-splice-host';
import {
	LOOK_SECONDS,
	LookClock,
	mine,
	PASSES,
	serverOf,
	silent,
	silentFor,
	waitOf,
	WholeServer,
	type IServer,
	type Verdict
} from './helpers/silent-server';

const ROLES = ['opener', 'acceptor'] as const;
type Role = (typeof ROLES)[number];
const other = (role: Role): Role => (role === 'opener' ? 'acceptor' : 'opener');
const HOUR = 3600;

const coin = spliceCoin('of the wallet');
const outpoint = coin.getId() + ':0';
/** The one that starts it adds a coin of its wallet. */
const SPLICE_IN: FinalSplicePlan = {
	localDelta: '10000',
	feeBudget: '500',
	feerate: 253,
	locktime: 0,
	inputs: [{ prevTxHex: coin.toHex(), vout: 0, sequence: 0xfffffffd }],
	outputs: [{ value: '10000', script: stubCoinScript().toString('hex') }]
};

interface IWorld {
	p: IRatedPair;
	/** Signs for release first. */
	first: 0 | 1;
	/** Started the splice, and signs second. */
	second: 0 | 1;
	servers: [IServer, IServer];
}

/** Side i's wallet, which signs the stub coins, and what it was asked to sign. */
interface IStubWallet {
	requests: ISpliceSignatureRequest[];
	refuses?: string;
}
function walletOf(p: IRatedPair, i: 0 | 1): IStubWallet {
	const wallet: IStubWallet = { requests: [] };
	p.managers[i].setFundingProvider({
		resolveFinalSpliceInputs: async (request: ISpliceSignatureRequest) => {
			// Of the class that closes the channel where a peer's message causes it.
			if (wallet.refuses) throw new FinalUpdateProtocolError(wallet.refuses);
			wallet.requests.push(request);
			return stubCoinWitnesses;
		},
		releaseInputPledges: async (): Promise<void> => undefined
	} as never);
	return wallet;
}
/** `second` starts `plan` with the wallet that the test gave it. */
async function begin(
	{ p, second }: IWorld,
	plan: FinalSplicePlan
): Promise<void> {
	p.managers[second].startFinalSplice(p.channelId, plan);
	await settleLong(p);
}

describe('A plain final splice while a chain server has no answer', function () {
	this.timeout(120_000);
	let s: Scratch;
	let clock: LookClock;
	let whole: WholeServer | undefined;
	before((): void => {
		conversionInit();
	});
	beforeEach((): void => {
		s = scratch('final-splice-server-silent-');
		clock = new LookClock();
	});
	afterEach((): void => {
		whole?.stop();
		whole = undefined;
		s.release();
		clock.stop();
	});

	async function world(
		starter: Role = 'opener',
		rules = true
	): Promise<IWorld> {
		const p = await ratedPair(s, { rules: { opener: rules, acceptor: rules } });
		const second = p[starter];
		return {
			p,
			second,
			first: (1 - second) as 0 | 1,
			servers: [serverOf(p, 0), serverOf(p, 1)]
		};
	}
	/** One server for all that side `i` asks, which knows the channel's funding. */
	async function wholeOf(p: IRatedPair, i: 0 | 1): Promise<WholeServer> {
		const { fundingTxHex, fundingOutputIndex } = p.stores[
			i
		].loadFinalActiveFunding(p.id)!;
		const tx = Transaction.fromHex(fundingTxHex);
		whole = new WholeServer(p, i);
		whole.has(tx, fundingOutputIndex, PAIR_HEIGHT);
		await whole.watch(tx, fundingOutputIndex, PAIR_HEIGHT + 6);
		return whole;
	}
	const signed = (p: IRatedPair, i: 0 | 1): boolean =>
		!!lastSpliceWire(attemptOf(p, i), true, MessageType.TX_SIGNATURES);

	/** Only `first` has signed for release, and nobody has given the splice up. */
	function expectWaits({ p, first, second }: IWorld, label = ''): void {
		expect(sentOf(p, 0, 'TX_ABORT'), label).to.deep.equal([]);
		for (const i of [0, 1] as const) {
			expect(attemptOf(p, i).aborted, label + ' given up').to.equal(undefined);
			expect(p.broadcasts[i], label + ' on the chain').to.have.length(0);
			// As while any splice is not signed.
			expect(rowOf(p, i).state, label).to.equal(ChannelState.CHANNEL_READY);
			expect(rowOf(p, i).htlcUsable, label + ' takes payments').to.equal(false);
		}
		expect(signed(p, first), label + ' first').to.equal(true);
		expect(signed(p, second), label + ' second').to.equal(false);
	}
	/** The splice is signed by both, and the channel takes payments again. */
	async function expectDone({ p }: IWorld, label = 'done'): Promise<string> {
		// One connection more, for the nonces of the new funding.
		if (!p.link.connected) {
			await p.reconnect();
			await settleLong(p);
		}
		const txid = expectSame(p, label);
		expect(txid, label).to.be.a('string');
		await payBothWays(p);
		for (const i of [0, 1] as const)
			expect(waitOf(p, i), label + ': nobody waits').to.equal(undefined);
		return txid!;
	}
	const reconnect = async ({ p }: IWorld): Promise<void> => {
		if (p.link.connected) p.disconnect();
		await p.reconnect();
		await settleLong(p);
	};
	async function waitingAgain(w: IWorld): Promise<void> {
		w.servers[w.second].says = silent;
		await startSplice(w.p, w.second);
		await clock.pass(w.p, LOOK_SECONDS);
	}
	/** The splice of `second` has the signature of `first`, and no answer yet. */
	async function waiting(w: IWorld): Promise<void> {
		await waitingAgain(w);
		expectWaits(w);
	}

	describe('for the side that signs second', () => {
		for (const starter of ROLES)
			it(`the ${starter}, once: goes on by itself on the same connection`, async () => {
				const w = await world(starter);
				let left = 1;
				w.servers[w.second].says = (): Verdict =>
					left-- > 0 ? 'unknown' : 'unspent';
				await startSplice(w.p, w.second);
				expectWaits(w);
				await clock.pass(w.p, 1);
				await expectDone(w);
				expect(w.p.recycled).to.deep.equal([[], []]);
				expect(w.p.errors).to.deep.equal([[], []]);
			});

		for (const starter of ROLES)
			it(`the ${starter}, for a day: is asked at each block, and goes on at the first with an answer`, async () => {
				const w = await world(starter);
				const { p, second } = w;
				const server = w.servers[second];
				await waiting(w);
				expect(server.asked).to.have.length(PASSES);
				await clock.pass(p, HOUR);
				expect(server.asked, 'between two blocks').to.have.length(PASSES);
				for (let block = 1; block <= 144; block++) {
					mine(p);
					await clock.pass(p, 600);
					expect(server.asked).to.have.length(PASSES * (block + 1));
				}
				expectWaits(w, 'after a day');
				expect(p.errors[second], 'told once').to.have.length(1);
				server.says = (): Verdict => 'unspent';
				await clock.pass(p, HOUR);
				expectWaits(w, 'before the next block');
				mine(p);
				await settleLong(p);
				await expectDone(w);
			});

		it('and blocks come in a burst: only one look runs at a time', async () => {
			const w = await world();
			const server = w.servers[w.second];
			await waiting(w);
			mine(w.p, 6);
			await clock.pass(w.p, 10 * LOOK_SECONDS);
			expect(server.asked).to.have.length(2 * PASSES);
			mine(w.p);
			await clock.pass(w.p, 1);
			mine(w.p, 6);
			await clock.pass(w.p, 10 * LOOK_SECONDS);
			expect(server.asked).to.have.length(3 * PASSES);
		});

		it('and each question takes 30 seconds to have none: a look ends with it, and the next block asks again', async () => {
			const w = await world();
			const server = w.servers[w.second];
			server.says = silentFor(30);
			await startSplice(w.p, w.second);
			await clock.pass(w.p, 30);
			expectWaits(w);
			expect(waitOf(w.p, w.second)?.waitsFor).to.equal('server');
			await clock.pass(w.p, 600);
			expect(server.asked).to.have.length(1);
			mine(w.p);
			await clock.pass(w.p, 600);
			expect(server.asked).to.have.length(2);
			server.says = (): Verdict => 'unspent';
			mine(w.p);
			await settleLong(w.p);
			await expectDone(w);
		});

		for (const restarts of ['first', 'second'] as const)
			it(`and the side that signs ${restarts} starts again: both keep the splice, and it goes on`, async () => {
				const w = await world();
				const { p, second } = w;
				const { asked } = w.servers[second];
				await waiting(w);
				p.crash(w[restarts], { reopen: true });
				setEraProvider(p);
				await reconnect(w);
				await clock.pass(p, 5 * LOOK_SECONDS);
				expectWaits(w, 'after the start');
				expect(asked, 'one look').to.have.length(2 * PASSES);
				await reconnect(w);
				await clock.pass(p, 5 * LOOK_SECONDS);
				expectWaits(w, 'after another connection');
				expect(asked, 'and one more').to.have.length(3 * PASSES);
				w.servers[second].says = (): Verdict => 'unspent';
				await reconnect(w);
				await expectDone(w);
			});

		it('over a connection that ended before its commitment_signed came: goes on, with one connection more for the nonces', async () => {
			const w = await world();
			const { p, second } = w;
			w.servers[second].says = silent;
			p.link.hold({ from: second, name: 'COMMITMENT_SIGNED' });
			await startSplice(p, second);
			p.disconnect();
			p.link.clearRules();
			await reconnect(w);
			await clock.pass(p, LOOK_SECONDS);
			expectWaits(w);
			expect(p.recycled).to.deep.equal([[], []]);
			w.servers[second].says = (): Verdict => 'unspent';
			mine(p);
			await settleLong(p);
			// The peer had named no nonce for the splice on this connection.
			expect(p.recycled[second]).to.have.length(1);
			await expectDone(w);
		});

		it('and it starts again with a server that tells it no depth either: nothing is given up', async () => {
			const w = await world();
			const { p, second } = w;
			await waiting(w);
			p.crash(second, { reopen: true });
			setEraProvider(p);
			await connectBeforeDepth(p);
			await settleLong(p);
			expect(attemptOf(p, second).aborted).to.equal(undefined);
			expect(signed(p, second)).to.equal(false);
			w.servers[second].says = (): Verdict => 'unspent';
			reportDepth(p, second);
			await settleLong(p);
			await expectDone(w);
		});

		it('and none for the chain watcher either, for an hour: goes on at the first check that has one', async () => {
			const w = await world();
			const { p, second } = w;
			const server = await wholeOf(p, second);
			server.silent = true;
			await startSplice(p, second);
			await clock.pass(p, LOOK_SECONDS);
			expectWaits(w);
			const said = waitOf(p, second);
			expect(said?.waitsFor).to.equal('server');
			await clock.pass(p, HOUR);
			// As on every channel whose server has no answer.
			expect(rowOf(p, second).state).to.equal(
				ChannelState.AWAITING_FUNDING_CONFIRMED
			);
			expect(rowOf(p, second).fundingUnreadSince).to.be.a('number');
			expect(waitOf(p, second)).to.deep.equal(said);
			expect(attemptOf(p, second).aborted).to.equal(undefined);
			server.silent = false;
			await clock.pass(p, 60);
			await expectDone(w);
			expect(rowOf(p, second).fundingUnreadSince).to.equal(undefined);
		});

		it('about a coin whose own transaction is gone, so that no server ever has one: it waits until a close by force', async () => {
			const w = await world();
			const { p, first, second } = w;
			walletOf(p, second);
			const server = await wholeOf(p, second);
			server.silent = true;
			await begin(w, SPLICE_IN);
			await clock.pass(p, LOOK_SECONDS);
			expectWaits(w);
			// It answers again. The coin was in no block, and another transaction
			// took the place of the one that made it.
			server.silent = false;
			for (let n = 1; n <= 6; n++) {
				server.newBlock(PAIR_HEIGHT + 6 + n, true);
				mine(p, 1, [first]);
				await clock.pass(p, 600);
			}
			await reconnect(w);
			await clock.pass(p, LOOK_SECONDS);
			expectWaits(w, 'six blocks and a connection later');
			expect(waitOf(p, second)?.waitsFor).to.equal('server');
			expect(
				p.managers[second].forceClose(p.channelId, p.closeScripts[second])
			).to.include({ ok: true });
			await settleLong(p);
			expect(rowOf(p, second).state).to.equal(ChannelState.FORCE_CLOSED);
			expect(waitOf(p, second)).to.equal(undefined);
			const [exit] = p.broadcasts[second].map((raw) =>
				Transaction.fromBuffer(raw)
			);
			expect(
				Buffer.from(exit.ins[0].hash).reverse().toString('hex'),
				'on the funding before the splice'
			).to.equal(p.fundingTxid);
		});

		for (const late of ['unspent', 'unknown'] as const)
			it(`and the connection ends while a look runs, whose answer is then "${late}": it signs nothing and asks no more`, async () => {
				const w = await world();
				const { p, second } = w;
				const server = w.servers[second];
				let answer: (verdict: Verdict) => void = () => undefined;
				server.says = (): Promise<Verdict> =>
					new Promise((resolve) => {
						answer = resolve;
					});
				await startSplice(p, second);
				p.disconnect();
				server.says = silent;
				answer(late);
				await clock.pass(p, LOOK_SECONDS);
				expect(signed(p, second)).to.equal(false);
				expect(server.asked).to.have.length(1);
				await reconnect(w);
				await clock.pass(p, LOOK_SECONDS);
				expectWaits(w);
				server.says = (): Verdict => 'unspent';
				mine(p);
				await settleLong(p);
				await expectDone(w);
			});

		it('and the peer repeats itself: that starts no look, and a wrong message ends nothing', async () => {
			const w = await world();
			const { p, first, second } = w;
			await waiting(w);
			const { asked } = w.servers[second];
			const said = p.link.sent.filter((m) => m.from === first);
			for (const name of ['TX_SIGNATURES', 'CHANNEL_READY']) {
				const again = said.find((m) => m.name === name)!;
				for (let n = 0; n < 5; n++)
					p.link.inject(first, again.type, again.payload);
			}
			await clock.pass(p, 5 * LOOK_SECONDS);
			expect(asked).to.have.length(PASSES);
			const complete = said.find((m) => m.name === 'TX_COMPLETE')!;
			p.link.inject(first, complete.type, complete.payload);
			await clock.pass(p, LOOK_SECONDS);
			expectWaits(w, 'after a wrong message');
			expect(p.errors[second].join()).to.include(
				'Unexpected interactive splice turn'
			);
			w.servers[second].says = (): Verdict => 'unspent';
			mine(p);
			await settleLong(p);
			await expectDone(w);
		});

		it('and its wallet cannot sign yet: that is no reason to give up either', async () => {
			const w = await world();
			const { p, second } = w;
			const wallet = walletOf(p, second);
			wallet.refuses = 'The list of coins is not loaded';
			await begin(w, ERA_SPLICE_OUT);
			expectWaits(w);
			mine(p, 3);
			await clock.pass(p, LOOK_SECONDS);
			expectWaits(w, 'three blocks later');
			expect(p.errors[second]).to.deep.equal([wallet.refuses]);
			delete wallet.refuses;
			mine(p);
			await settleLong(p);
			await expectDone(w);
		});
	});

	describe('for the side that signs first', () => {
		for (const starter of ROLES)
			it(`the ${other(starter)}, once: the splice goes on`, async () => {
				const w = await world(starter);
				let left = 1;
				w.servers[w.first].says = (): Verdict =>
					left-- > 0 ? 'unknown' : 'unspent';
				await startSplice(w.p, w.second);
				expect(signed(w.p, w.first)).to.equal(false);
				await clock.pass(w.p, 1);
				await expectDone(w);
				expect(sentOf(w.p, 0, 'TX_ABORT')).to.deep.equal([]);
			});

		it('for 12 seconds: it gives the splice up in the words it always had, and both go on', async () => {
			const w = await world();
			const { p, first, second } = w;
			w.servers[first].says = silent;
			await startSplice(p, second);
			await clock.pass(p, LOOK_SECONDS - 1);
			expect(sentOf(p, 0, 'TX_ABORT')).to.deep.equal([]);
			await clock.pass(p, 1);
			expect(w.servers[first].asked).to.have.length(PASSES);
			const aborts = p.link.sent.filter((m) => m.name === 'TX_ABORT');
			expect(aborts.map((m) => m.from)).to.deep.equal([first, second]);
			expect(decodeTxAbortMessage(aborts[0].payload).data.toString()).to.equal(
				'Refused splice negotiation'
			);
			expect(expectSame(p, 'given up')).to.equal(undefined);
			for (const i of [0, 1] as const) expect(signed(p, i)).to.equal(false);
			await payBothWays(p);
			w.servers[first].says = (): Verdict => 'unspent';
			await fundEraSplice({ p }, 'again', ERA_SPLICE_OUT, second);
		});

		it('over a new connection: the splice goes on once there is one', async () => {
			const w = await world();
			const { p, first, second } = w;
			w.servers[first].says = silent;
			await startSplice(p, second);
			await clock.pass(p, 1);
			await reconnect(w);
			await clock.pass(p, 1);
			expect(sentOf(p, 0, 'TX_ABORT')).to.deep.equal([]);
			w.servers[first].says = (): Verdict => 'unspent';
			await clock.pass(p, LOOK_SECONDS);
			await expectDone(w);
		});
	});

	describe('and an answer comes that a coin is spent', () => {
		const spent =
			(...gone: string[]) =>
			(asked: string): Verdict =>
				gone.includes(asked) ? 'spent-or-missing' : 'unspent';

		it('before anybody has signed: the splice is given up at once, and both go on', async () => {
			const w = await world();
			const { p, first, second } = w;
			w.servers[first].says = spent(outpoint);
			walletOf(p, second);
			await begin(w, SPLICE_IN);
			expect(sentOf(p, 0, 'TX_ABORT')).to.deep.equal([
				`${first}:TX_ABORT`,
				`${second}:TX_ABORT`
			]);
			expect(expectSame(p, 'given up')).to.equal(undefined);
			await payBothWays(p);
		});

		for (const starter of ROLES)
			it(`after the peer has signed: the ${starter} signs all the same, and the channel goes on with a splice that cannot confirm`, async () => {
				const w = await world(starter);
				const { p, second } = w;
				w.servers[second].says = spent(outpoint);
				const wallet = walletOf(p, second);
				await begin(w, SPLICE_IN);
				const splice = await expectDone(w, 'both have signed');
				expect(sentOf(p, 0, 'TX_ABORT')).to.deep.equal([]);
				expect(p.errors).to.deep.equal([[], []]);
				// The wallet does not list that coin any more, so it is told which.
				const [{ candidate, spent: gone }] = wallet.requests as (Pick<
					ISpliceSignatureRequest,
					'candidate'
				> & { spent?: readonly number[] })[];
				expect(wallet.requests).to.have.length(1);
				expect(gone).to.deep.equal(candidate.localInputs);
				for (const i of [0, 1] as const) p.crash(i, { reopen: true });
				setEraProvider(p);
				await reconnect(w);
				mine(p, 20);
				await clock.pass(p, HOUR);
				expect(await expectDone(w, 'after a start and 20 blocks')).to.equal(
					splice
				);
				expectAgreed({ ...p, broadcasts: [[], []] }, 253);
			});

		it('that later leaves the chain again: the splice confirms after all, and both use it', async () => {
			const w = await world();
			const { p, second } = w;
			w.servers[second].says = spent(outpoint);
			walletOf(p, second);
			await begin(w, SPLICE_IN);
			const splice = await expectDone(w);
			mine(p, 2);
			await settleLong(p);
			confirmFunding(p, splice, PAIR_HEIGHT - 8);
			await settleLong(p);
			for (const i of [0, 1] as const)
				expect(activeOf({ p }, i).split(':')[0], `side ${i}`).to.equal(splice);
			await payBothWays(p);
			expect(rowOf(p, second).fundingSatoshis).to.equal(150_000n);
		});

		it('while another has none: nothing is signed on it', async () => {
			const w = await world();
			const { p, second } = w;
			w.servers[second].says = (asked): Verdict =>
				asked === outpoint ? 'spent-or-missing' : 'unknown';
			walletOf(p, second);
			await begin(w, SPLICE_IN);
			await clock.pass(p, LOOK_SECONDS);
			expectWaits(w);
			w.servers[second].says = spent(outpoint);
			mine(p);
			await settleLong(p);
			await expectDone(w);
		});

		it('is not outlived by an earlier one: each time all coins are asked about anew', async () => {
			const w = await world();
			const { p, second } = w;
			const funding = p.fundingTxid + ':0';
			const says: Record<string, Verdict[]> = {
				[funding]: ['unspent', 'spent-or-missing'],
				[outpoint]: ['unknown', 'unspent']
			};
			w.servers[second].says = (asked): Verdict =>
				says[asked].length > 1 ? says[asked].shift()! : says[asked][0];
			walletOf(p, second);
			await begin(w, SPLICE_IN);
			expect(w.servers[second].asked, 'the coin had no answer').to.deep.equal([
				funding,
				outpoint
			]);
			await clock.pass(p, LOOK_SECONDS);
			expectWaits(w);
		});

		it('and it is the funding of the channel: nothing is signed or given up, and the next answer decides', async () => {
			const w = await world();
			const { p, second } = w;
			w.servers[second].says = (): Verdict => 'spent-or-missing';
			await startSplice(p, second);
			expectWaits(w);
			w.servers[second].says = (): Verdict => 'unspent';
			mine(p);
			await settleLong(p);
			await expectDone(w);
		});

		it('and it is the funding of the channel, by a close of the peer: the splice ends with the channel', async () => {
			const w = await world();
			const { p, first, second } = w;
			w.servers[second].says = (): Verdict => 'spent-or-missing';
			await startSplice(p, second);
			expect(
				p.managers[first].forceClose(p.channelId, p.closeScripts[first])
			).to.include({
				ok: true
			});
			const close = Transaction.fromBuffer(p.broadcasts[first].at(-1)!);
			p.managers[second].handleFundingSpent(
				p.channelId,
				close,
				PAIR_HEIGHT + 1,
				Buffer.alloc(0)
			);
			const asked = w.servers[second].asked.length;
			mine(p, 6);
			await clock.pass(p, HOUR);
			expect(w.servers[second].asked).to.have.length(asked);
			expect(signed(p, second)).to.equal(false);
			expect(rowOf(p, second).state).to.equal(ChannelState.FORCE_CLOSED);
			expect(waitOf(p, second)).to.equal(undefined);
			expect(p.broadcasts[second]).to.have.length(0);
		});
	});

	describe('the row of the channel', () => {
		for (const rules of [true, false])
			it(`says who waits for what and since when, ${
				rules ? 'under' : 'without'
			} mainnet's rules, until the splice goes on`, async () => {
				const w = await world('opener', rules);
				const { p, first, second } = w;
				w.servers[second].says = silent;
				const begun = Date.now();
				await startSplice(p, second);
				expect(waitOf(p, second), 'the first look runs').to.equal(undefined);
				expect(waitOf(p, first)).to.deep.equal({
					waitsFor: 'peer',
					since: begun
				});
				await clock.pass(p, LOOK_SECONDS);
				const said = waitOf(p, second);
				expect(said).to.deep.equal({
					waitsFor: 'server',
					since: begun + LOOK_SECONDS * 1000
				});
				mine(p, 1);
				await clock.pass(p, 24 * HOUR);
				await reconnect(w);
				await clock.pass(p, LOOK_SECONDS);
				expect(waitOf(p, second), 'a day later').to.deep.equal(said);
				expect(waitOf(p, first)).to.deep.equal({
					waitsFor: 'peer',
					since: begun
				});
				w.servers[second].says = (): Verdict => 'unspent';
				mine(p);
				await settleLong(p);
				for (const i of [0, 1] as const)
					expect(waitOf(p, i), `side ${i}, at once`).to.equal(undefined);
				await expectDone(w);
			});

		it('says it again after a start, and no longer than it is so', async () => {
			const w = await world();
			const { p, first, second } = w;
			await waiting(w);
			await clock.pass(p, HOUR);
			for (const i of [0, 1] as const) p.crash(i, { reopen: true });
			setEraProvider(p);
			await reconnect(w);
			await clock.pass(p, LOOK_SECONDS);
			const started = Date.now() - LOOK_SECONDS * 1000;
			expect(waitOf(p, first)).to.deep.equal({
				waitsFor: 'peer',
				since: started
			});
			expect(waitOf(p, second)).to.deep.equal({
				waitsFor: 'server',
				since: started + LOOK_SECONDS * 1000
			});
			w.servers[second].says = (): Verdict => 'unspent';
			mine(p);
			await settleLong(p);
			for (const i of [0, 1] as const)
				expect(waitOf(p, i), `side ${i}, at once`).to.equal(undefined);
			for (const i of [0, 1] as const) p.crash(i, { reopen: true });
			setEraProvider(p);
			for (const i of [0, 1] as const)
				expect(waitOf(p, i), `side ${i} after a start`).to.equal(undefined);
			await reconnect(w);
			await expectDone(w);
		});

		it('names the wallet when it is what waits, and the server again when that is', async () => {
			const w = await world();
			const { p, second } = w;
			const wallet = walletOf(p, second);
			wallet.refuses = 'The list of coins is not loaded';
			await begin(w, ERA_SPLICE_OUT);
			const since = Date.now();
			expect(waitOf(p, second)).to.deep.equal({ waitsFor: 'wallet', since });
			w.servers[second].says = silent;
			mine(p);
			await clock.pass(p, LOOK_SECONDS);
			expect(waitOf(p, second)).to.deep.equal({
				waitsFor: 'server',
				since: since + LOOK_SECONDS * 1000
			});
		});

		it('says nothing of it once the splice is given up, or the channel closes', async () => {
			const w = await world();
			const { p, first, second } = w;
			w.servers[first].says = silent;
			await startSplice(p, second);
			await clock.pass(p, LOOK_SECONDS);
			for (const i of [0, 1] as const)
				expect(waitOf(p, i), `side ${i}, given up`).to.equal(undefined);
			w.servers[first].says = (): Verdict => 'unspent';
			await waitingAgain(w);
			for (const i of [0, 1] as const) {
				expect(waitOf(p, i), `side ${i} waits`).to.not.equal(undefined);
				p.managers[i].forceClose(p.channelId, p.closeScripts[i]);
				expect(waitOf(p, i), `side ${i} closes`).to.equal(undefined);
			}
		});
	});
});

describe('The side that signed a plain final splice first, and closes by force while the peer has not signed', function () {
	this.timeout(120_000);
	let s: Scratch;
	before((): void => {
		conversionInit();
	});
	beforeEach((): void => {
		s = scratch('final-splice-first-leaves-');
	});
	afterEach((): void => s.release());

	it('has its money also when the peer signs after that, and a block has the splice and not the close', async () => {
		const w = exitWorld(s, { rules: true, packages: 'taken', estimate: 15 });
		const { stores, sides } = w.pair;
		const wire = plainWire(stores, sides, w.id, false);
		await wire.drain();
		// The peer starts it, so this side signs first.
		(wire.splices[1] as unknown as { verify: unknown }).verify = async () =>
			silent();
		wire.splices[1].start(w.id, ERA_SPLICE_OUT);
		await wire.drain();
		wire.destroy();
		await w.start();
		expect(w.forceClose()).to.deep.equal({ ok: true });
		await w.block();
		expect(w.sends()).to.include('our commitment');

		const peers = stores[1].finalSpliceSession(w.id, sides[1].root);
		expect(peers.next()?.verify, 'the peer has not signed').to.be.an('object');
		peers.next(() => []);
		const splice = Transaction.fromBuffer(peers.next()!.broadcast!);
		const commitment = w.store
			.loadFinalFundingExits(w.id)
			.map(({ exit }) => Transaction.fromBuffer(exit))
			.find(({ ins }) => ins[0].hash.equals(splice.getHash()))!;
		w.known.push(['the splice', splice], ['on the splice', commitment]);
		w.forgetAll();
		w.inBlock(splice, w.chain.height + 1);
		await w.block();
		expect(w.sends()).to.include('on the splice');
		await w.mine();
		// The delay of its own commitment.
		await w.block(61);
		expect(w.sends()).to.deep.equal([w.claimOf(commitment, 89_050)]);
		await w.mine();
		const { closingTxid, outputs = [] } = w.row.closeStatus!;
		expect(closingTxid).to.equal(commitment.getId());
		expect(outputs).to.have.length(1);
		expect(outputs[0]).to.include({
			kind: 'balance',
			valueSats: 89_050,
			spendingHeight: w.chain.height
		});
	});
});
