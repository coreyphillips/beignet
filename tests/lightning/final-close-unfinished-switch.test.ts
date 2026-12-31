/**
 * A cooperative close after a switch that came to nothing at one side only. Of
 * the two sides of a switch the giver signs it for release first. When the
 * switch then ends at the other side, the taker, the giver still holds its
 * release, and hangs up on a `shutdown` until its own cancel of the switch is
 * deep and the taker has answered it. So until then the taker refuses to
 * close, and a close that is on record already waits. Nothing is closed by
 * force for it, and nobody hangs up.
 */
import { expect } from 'chai';
import sinon from 'sinon';
import { ChannelErrorCode } from '../../src/lightning/channel/channel-actions';
import { closed, run, SCRIPTS } from './helpers/asset-close-run';
import { nextIdOf, profileAdd } from './helpers/asset-payments-outbox';
import { scratch, type Scratch } from './helpers/channel-type-pairs';
import { expectClosed } from './helpers/close-messages';
import { CancelPort, cancelled } from './helpers/conversion-cancel';
import {
	CONFLICT_HEIGHT,
	conflictModule,
	factsOf,
	isAck,
	isRequest,
	type IConversionChainHandle
} from './helpers/conversion-conflict';
import {
	candidateTxidOf,
	giverSide,
	kindsOf,
	startFunding
} from './helpers/conversion-funding';
import { ERA_SPLICE_OUT } from './helpers/conversion-lock';
import {
	attemptOf,
	conversionInit,
	PAIR_HEIGHT,
	type IConversionPair,
	type IWireMessage,
	type Role
} from './helpers/conversion-managers';
import { settleLong } from './helpers/conversion-two-exits';
import { offer, ratedPair, setRate } from './helpers/final-rates';

const SIGNING =
	'This channel cannot close while a switch of it is being signed; try again in three minutes';
const HELD =
	'This channel cannot close while its other side still holds a switch that did not go through; try again in an hour';

interface ISwitch {
	p: IConversionPair;
	/** The giver, and the taker, which closes. */
	G: 0 | 1;
	K: 0 | 1;
	expectClosed(): void;
}

/** How a switch that the giver has released ends at the taker. */
interface IEnd {
	/** Set up before the switch starts. */
	before(w: ISwitch): void;
	/** It takes this long, while the close is refused as one that is signed. */
	seconds?: number;
	/** The taker hears of the release on the next connection only. */
	unread?: 'cut' | 'stop';
}

const fromGiver =
	({ G }: ISwitch, names: RegExp) =>
	(m: IWireMessage): boolean =>
		m.from === G && names.test(m.name);
const loseRelease = (w: ISwitch): void =>
	w.p.link.drop(fromGiver(w, /^TX_SIGNATURES$/));
const CUT: IEnd = { before: loseRelease, unread: 'cut' };
const ENDS: [string, IEnd][] = [
	[
		'our chain server does not answer',
		{
			before: ({ p, K }) => (p.verifiers[K] = async () => 'unknown'),
			seconds: 12
		}
	],
	[
		'our wallet does not answer',
		{
			before: ({ p, K }) =>
				(p.hosts[K].signFunding = () => new Promise(() => undefined)),
			seconds: 15
		}
	],
	[
		'our wallet declines to sign',
		{
			before: ({ p, K }) =>
				(p.hosts[K].signFunding = () => {
					throw new Error('The wallet is locked');
				})
		}
	],
	[
		'it had ended here just before the release was read',
		{
			before: ({ p, K }) =>
				(p.hosts[K].retainExits = () => {
					throw new Error('The wallet is locked');
				})
		}
	],
	[
		'the peer falls silent',
		{
			before: (w) => w.p.link.hold(fromGiver(w, /^(TX_SIGNATURES|TX_ABORT)$/)),
			seconds: 84 + 30,
			unread: 'cut'
		}
	],
	['the connection is cut', CUT],
	['we stop', { before: loseRelease, unread: 'stop' }]
];

for (const kind of ['plain', 'asset'] as const)
	describe(`A cooperative close of ${
		kind === 'plain' ? 'a plain final' : 'an asset'
	} channel whose peer holds a switch that ended here`, function () {
		this.timeout(120_000);
		let s: Scratch;
		let clock: sinon.SinonFakeTimers | undefined;
		let chain: IConversionChainHandle;
		before((): void => {
			conversionInit();
		});
		beforeEach((): void => {
			s = scratch('final-close-unfinished-switch-');
		});
		afterEach((): void => {
			clock?.restore();
			clock = undefined;
			s.release();
		});

		async function pair(giver?: Role): Promise<ISwitch> {
			let p: IConversionPair;
			let expectBoth: () => void;
			if (kind === 'asset') {
				const r = await run(s, 6, { fundingSigner: 'sign' });
				p = r.p;
				expectBoth = (): void => void closed(r);
			} else {
				p = await ratedPair(s, {
					rules: { opener: false, acceptor: false },
					fundingSigner: 'sign'
				});
				expectBoth = (): void => expectClosed(p);
			}
			const G = giverSide(p, giver);
			chain = conflictModule().attachConversionChain(
				p.managers[G],
				new CancelPort()
			);
			return { p, G, K: (1 - G) as 0 | 1, expectClosed: expectBoth };
		}

		const close = ({
			p,
			K
		}: ISwitch): ReturnType<ISwitch['p']['managers'][0]['initiateShutdown']> =>
			p.managers[K].initiateShutdown(p.channelId, SCRIPTS[K]);
		/** The close is refused as one to try again, and nothing comes of it. */
		async function expectRefused(w: ISwitch, error: string): Promise<void> {
			const sent = w.p.link.sent.length;
			expect(close(w)).to.deep.include({
				ok: false,
				code: ChannelErrorCode.BUSY,
				error
			});
			await settleLong(w.p);
			expect(w.p.link.sent).to.have.length(sent);
			expect(w.p.stores[w.K].loadFinalSimpleClose(w.p.id)).to.equal(null);
		}
		async function connectAgain({ p }: ISwitch): Promise<void> {
			if (p.link.connected) p.disconnect();
			await p.reconnect();
			await settleLong(p);
		}
		/** The switch has ended at the taker, and the giver holds its release. */
		async function unfinished(end: IEnd, giver?: Role): Promise<ISwitch> {
			const w = await pair(giver);
			const { p, G, K } = w;
			end.before(w);
			if (end.seconds)
				clock = sinon.useFakeTimers({
					now: Date.now(),
					toFake: ['Date', 'setTimeout', 'clearTimeout']
				});
			await startFunding(p, 0, { giver });
			await settleLong(p);
			for (let n = 0; n < (end.seconds ?? 0); n++) {
				if (n % 10 === 0 || n + 1 === end.seconds)
					await expectRefused(w, SIGNING);
				await clock!.tickAsync(1000);
				await settleLong(p);
			}
			clock?.restore();
			p.link.clearRules();
			if (end.unread) {
				if (!end.seconds) await expectRefused(w, SIGNING);
				if (end.unread === 'stop') p.crash(K, { reopen: true });
				else if (p.link.connected) p.disconnect();
				p.link.lose();
				for (const hungUp of p.recycled) hungUp.length = 0;
				await connectAgain(w);
			}
			expect(attemptOf(p.managers[K], p.id)).to.equal(undefined);
			expect(
				[G, K].map((i) => kindsOf(p, i).includes('conversion-released'))
			).to.deep.equal([true, false]);
			return w;
		}
		/** The giver's own cancel is 6 blocks deep. */
		async function cancelIsDeep({ p, G }: ISwitch): Promise<void> {
			const { cancelTxid } = await cancelled({ p }, G);
			chain.verdict(
				p.id,
				candidateTxidOf(p.stores[G], p.id),
				cancelTxid,
				factsOf({ p }, G).localInputs[0],
				CONFLICT_HEIGHT
			);
			await settleLong(p);
		}
		const expectReverted = ({ p, G }: ISwitch): void =>
			expect(kindsOf(p, G)).to.include('conversion-reverted') as never;
		const expectNobodyHungUp = ({ p }: ISwitch): void => {
			expect(p.link.connected).to.equal(true);
			expect(p.recycled).to.deep.equal([[], []]);
		};

		for (const [when, end] of ENDS)
			it(`is refused after ${when}, and goes through once the peer has cancelled the switch`, async () => {
				const w = await unfinished(end);
				await expectRefused(w, HELD);
				await connectAgain(w);
				await expectRefused(w, HELD);
				expectNobodyHungUp(w);
				await cancelIsDeep(w);
				expectReverted(w);
				expect(close(w)).to.include({ ok: true });
				await settleLong(w.p);
				w.expectClosed();
				expectNobodyHungUp(w);
			});

		it('is not all that waits for that: no payment, feerate or splice of ours begins either', async () => {
			// The opener is the side that sets the feerate.
			const w = await unfinished(CUT, 'acceptor');
			const { p, K } = w;
			const asked = async (ask: () => unknown): Promise<string | undefined> => {
				try {
					return ((await ask()) as { error?: string } | undefined)?.error;
				} catch (error) {
					return (error as Error).message;
				}
			};
			const pays = (): unknown =>
				kind === 'plain'
					? offer(p, K)
					: profileAdd(
							p.managers[K],
							p.channelId,
							nextIdOf(p.stores[K], p.id),
							1,
							{ cltvExpiry: PAIR_HEIGHT + 400 }
					  );
			const setsRate = (): unknown =>
				kind === 'plain'
					? setRate(p, 300, K)
					: p.managers[K].startAssetSpliceUpdate(p.channelId, [
							{ kind: 'fee', feeratePerKw: 300 }
					  ]);
			const splices = (): void =>
				p.managers[K].startFinalSplice(p.channelId, ERA_SPLICE_OUT);
			const sent = p.link.sent.length;
			for (const ask of [
				pays,
				setsRate,
				...(kind === 'plain' ? [splices] : [])
			])
				expect(await asked(ask)).to.equal(
					'A conversion of this channel is in progress'
				);
			await settleLong(p);
			expect(p.link.sent).to.have.length(sent);
			expectNobodyHungUp(w);
			await cancelIsDeep(w);
			expectReverted(w);
			for (const ask of [setsRate, pays]) {
				const mark = p.link.sent.length;
				expect(await asked(ask)).to.equal(undefined);
				await settleLong(p);
				expect(p.link.sent.length).to.be.above(mark);
			}
			expectNobodyHungUp(w);
			expect(p.errors[K]).to.deep.equal([]);
		});

		it('goes through on a later connection than the one that ended the switch', async () => {
			const w = await unfinished(CUT);
			await cancelIsDeep(w);
			await connectAgain(w);
			expectReverted(w);
			expect(close(w)).to.include({ ok: true });
			await settleLong(w.p);
			w.expectClosed();
		});

		it('is not needed for a close by force, which is taken at any time', async () => {
			const w = await unfinished(CUT);
			expect(
				w.p.managers[w.K].forceClose(w.p.channelId, SCRIPTS[w.K])
			).to.include({ ok: true });
		});

		it('is refused again when the answer that ends the switch was lost with its connection', async () => {
			const w = await unfinished(CUT);
			const { p } = w;
			p.link.drop(isAck);
			await cancelIsDeep(w);
			expect(p.link.dropped.filter(isAck)).to.have.length(1);
			p.disconnect();
			p.link.clearRules();
			p.link.hold(isRequest);
			await p.reconnect();
			await settleLong(p);
			await expectRefused(w, HELD);
			p.link.clearRules();
			p.link.release();
			await settleLong(p);
			expectReverted(w);
			expect(close(w)).to.include({ ok: true });
			await settleLong(p);
			w.expectClosed();
		});

		it('goes through when the peer asks in the same breath as it connects', async () => {
			const w = await unfinished(CUT);
			const { p, G } = w;
			p.link.hold(isRequest);
			await cancelIsDeep(w);
			p.disconnect();
			p.link.lose();
			p.link.clearRules();
			// All that the giver sends on the new connection is read in one turn.
			p.link.hold((m) => m.from === G);
			await p.reconnect();
			await settleLong(p);
			expect(p.link.held.some(isRequest)).to.equal(true);
			p.link.clearRules();
			p.link.burst((m) => m.from === G);
			p.link.release();
			await settleLong(p);
			expectReverted(w);
			expect(close(w)).to.include({ ok: true });
			await settleLong(p);
			w.expectClosed();
			expectNobodyHungUp(w);
		});

		for (const stop of [false, true])
			it(`waits when it is on record already${
				stop ? ', after a stop as well' : ''
			}, and goes on by itself behind our answer`, async () => {
				const w = await unfinished(CUT);
				const { p, G, K } = w;
				// An earlier version does not note the release, so it takes the close.
				const { assetConversion } = p.managers[K] as unknown as {
					assetConversion: { peerReleased?: Map<string, unknown> };
				};
				assetConversion.peerReleased?.clear();
				expect(close(w)).to.include({ ok: true });
				await settleLong(p);
				expect(p.stores[K].loadFinalSimpleClose(p.id)).to.not.equal(null);
				expect(p.recycled[G]).to.have.length(1);
				p.recycled[G].length = 0;
				if (stop) p.crash(K, { reopen: true });
				const mark = p.link.sent.length;
				await connectAgain(w);
				for (const m of p.managers) m.handleNewBlock(CONFLICT_HEIGHT);
				await settleLong(p);
				const names = (): string[] =>
					p.link.sent.slice(mark).map((m) => m.from + ':' + m.name);
				expect(names()).to.not.include(`${K}:SHUTDOWN`);
				expectNobodyHungUp(w);
				await cancelIsDeep(w);
				expectReverted(w);
				const answer = p.link.sent.findIndex(isAck);
				expect(p.link.sent[answer + 1]).to.include({
					from: K,
					name: 'SHUTDOWN'
				});
				w.expectClosed();
				expectNobodyHungUp(w);
			});
	});
