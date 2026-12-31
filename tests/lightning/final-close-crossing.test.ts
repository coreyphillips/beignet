/**
 * A cooperative close of a plain final channel that crosses a splice, or a
 * switch to an asset, that the other side begins. A close cannot be taken back,
 * so what is not agreed yet ends, the `shutdown` is read, and the close goes on
 * by itself. A close gives up nothing that a side has signed for release: one
 * that would is refused before anything is sent.
 */
import { expect } from 'chai';
import sinon from 'sinon';
import { ChannelErrorCode } from '../../src/lightning/channel/channel-actions';
import { lastSpliceWire } from '../../src/lightning/channel/final-splice-transcript';
import { MessageType } from '../../src/lightning/message/types';
import { scratch, type Scratch } from './helpers/channel-type-pairs';
import {
	closeWhileSigning,
	closeWhileWalletSigns,
	cross,
	expectClosed,
	madeShutdown,
	sentOf,
	WHILE_SIGNING
} from './helpers/close-messages';
import { releasedEntry } from './helpers/conversion-funding';
import { ERA_SPLICE_OUT } from './helpers/conversion-lock';
import {
	agreeOnTerms,
	attemptOf as switchOf,
	conversionInit,
	startConversion
} from './helpers/conversion-managers';
import { toPhase } from './helpers/conversion-signing';
import { settleLong } from './helpers/conversion-two-exits';
import {
	payBothWays,
	ratedPair,
	reportDepth,
	type IRatedPair
} from './helpers/final-rates';
import {
	attemptOf,
	connectAgain,
	expectSame,
	startSplice
} from './helpers/final-splice-cut';
import { LOOK_SECONDS, LookClock } from './helpers/silent-server';

const NONE = { opener: false, acceptor: false };
const ROLES = ['opener', 'acceptor'] as const;

describe('A cooperative close of a plain final channel that crosses', function () {
	this.timeout(120_000);
	let s: Scratch;
	let looks: LookClock | undefined;
	before((): void => {
		conversionInit();
	});
	beforeEach((): void => {
		s = scratch('final-close-crossing-');
	});
	afterEach((): void => {
		looks?.stop();
		looks = undefined;
		s.release();
	});

	/** Each side's `shutdown`, whose bytes are the same each time it is sent. */
	function expectOneShutdown(p: IRatedPair, i: 0 | 1, times: number): void {
		const sent = p.link.sent
			.filter((m) => m.from === i && m.name === 'SHUTDOWN')
			.map((m) => m.payload.toString('hex'));
		expect(sent).to.have.length(times);
		expect(new Set(sent).size).to.equal(1);
	}

	describe("the other side's splice", () => {
		const pair = (): Promise<IRatedPair> => ratedPair(s, { rules: NONE });
		const splice =
			(p: IRatedPair, i: 0 | 1): (() => void) =>
			(): void =>
				p.managers[i].startFinalSplice(p.channelId, ERA_SPLICE_OUT);

		for (const splicing of ROLES)
			for (const first of ['stfu', 'shutdown'] as const)
				it(`of the ${splicing}, whose ${first} is read first: the splice ends and the close goes on`, async () => {
					const p = await pair();
					await payBothWays(p);
					const [S, C] = splicing === 'opener' ? [0, 1] : [1, 0];
					const ended: unknown[][] = [];
					p.managers[S].on('splice:aborted', (...told) => ended.push(told));
					const mark = p.link.sent.length;
					const closing = await cross(p, {
						begin: splice(p, S as 0 | 1),
						closer: C as 0 | 1,
						script: p.closeScripts[C],
						read: 0,
						first: (first === 'stfu' ? S : C) as 0 | 1
					});
					expect(closing).to.include({ ok: true });
					expectClosed(p);
					expect(p.errors).to.deep.equal([[], []]);
					expect(attemptOf(p, S as 0 | 1).aborted).to.be.a('string');
					expect(attemptOf(p, C as 0 | 1)).to.equal(undefined);
					expect(ended).to.have.length(1);
					expect(ended[0][0]).to.deep.equal(p.channelId);
					expect(sentOf(p, mark, 'TX_ABORT')).to.deep.equal([`${C}:TX_ABORT`]);
					expectOneShutdown(p, C as 0 | 1, 1);
				});

		for (const splicing of ROLES)
			it(`of the ${splicing}, though a closing side of an earlier version does not answer the stfu`, async () => {
				const p = await pair();
				const [S, C] = splicing === 'opener' ? [0, 1] : [1, 0];
				const mark = p.link.sent.length;
				p.link.drop({ from: C as 0 | 1, name: 'TX_ABORT' });
				p.managers[C].initiateShutdown(p.channelId, p.closeScripts[C]);
				splice(p, S as 0 | 1)();
				await settleLong(p);
				expectClosed(p);
				expect(p.errors).to.deep.equal([[], []]);
				expect(sentOf(p, mark, 'TX_ABORT')).to.deep.equal([`${C}:TX_ABORT`]);
			});

		for (const splicing of ROLES)
			it(`of the ${splicing}, though it is of an earlier version and does not end it at our shutdown`, async () => {
				const p = await pair();
				const [S, C] = splicing === 'opener' ? [0, 1] : [1, 0];
				const { finalSplice } = p.managers[S] as unknown as {
					finalSplice: { endForClose?(): Promise<void> };
				};
				finalSplice.endForClose = async (): Promise<void> => undefined;
				const mark = p.link.sent.length;
				await cross(p, {
					begin: splice(p, S as 0 | 1),
					closer: C as 0 | 1,
					script: p.closeScripts[C],
					read: 0,
					first: C as 0 | 1
				});
				expectClosed(p);
				expect(p.errors[C]).to.deep.equal([]);
				expect(sentOf(p, mark, 'TX_ABORT')).to.deep.equal([
					`${C}:TX_ABORT`,
					`${S}:TX_ABORT`
				]);
				expectOneShutdown(p, C as 0 | 1, 2);
			});

		/** Side i reads a `shutdown`, though our own peer sends none during a splice. */
		const readsShutdown = async (p: IRatedPair, i: number): Promise<void> => {
			p.managers[i].handleMessage(
				p.nodeIds[1 - i],
				MessageType.SHUTDOWN,
				madeShutdown(p, p.closeScripts[1 - i])
			);
			await settleLong(p);
		};

		for (const splicing of ROLES)
			it(`of the ${splicing}, though both had agreed to it: the peer hears of the end before it hears of our close`, async () => {
				const p = await pair();
				const S = p[splicing];
				p.link.hold('SPLICE_ACK');
				await startSplice(p, S);
				const mark = p.link.sent.length;
				// The peer here answers with one of its own, which is another.
				p.link.drop({ from: (1 - S) as 0 | 1, name: 'SHUTDOWN' });
				await readsShutdown(p, S);
				expect(
					p.link.sent.slice(mark, mark + 3).map((m) => m.from + ':' + m.name)
				).to.deep.equal([
					`${S}:TX_ABORT`,
					`${S}:SHUTDOWN`,
					`${S}:CLOSING_COMPLETE`
				]);
				expect(p.errors[S]).to.deep.equal([]);
				for (const i of [0, 1] as const)
					expect(attemptOf(p, i).aborted).to.be.a('string');
			});

		for (const splicing of ROLES)
			it(`of the ${splicing}, but not after a side has signed it for release`, async () => {
				const p = await pair();
				const [S, other] = splicing === 'opener' ? [0, 1] : [1, 0];
				// The side that did not start it signs for release first.
				p.link.hold({ from: other as 0 | 1, name: 'TX_SIGNATURES' });
				await startSplice(p, S as 0 | 1);
				await readsShutdown(p, other);
				expect(attemptOf(p, other as 0 | 1).aborted).to.equal(undefined);
				expect(p.stores[other].loadFinalSimpleClose(p.id)).to.equal(null);
				expect(p.errors[other].join()).to.include(
					'Final close requires live funding'
				);
				p.link.clearRules();
				p.link.release();
				await settleLong(p);
				expect(expectSame(p, 'released')).to.be.a('string');
			});

		it('nor one that only its peer has signed for release', async () => {
			looks = new LookClock();
			const p = await pair();
			const [found] = p.verifiers;
			// The opener signs second here. It waits for its chain backend, and the
			// depth of the funding is gone when that answers.
			let answer!: (verdict: 'unspent') => void;
			p.verifiers[0] = (): Promise<'unspent'> =>
				new Promise((resolve) => (answer = resolve));
			await startSplice(p, 0);
			p.managers[0].forgetFinalFundingConfirmation(p.channelId);
			answer('unspent');
			await settleLong(p);
			// The close is read when the depth is back and the backend is not.
			p.verifiers[0] = async (): Promise<'unknown'> => 'unknown';
			await readsShutdown(p, 0);
			reportDepth(p, 0);
			await looks.pass(p, LOOK_SECONDS);
			expect(
				[false, true].map(
					(local) =>
						!!lastSpliceWire(attemptOf(p, 0), local, MessageType.TX_SIGNATURES)
				)
			).to.deep.equal([true, false]);
			expect(p.errors[0].join()).to.include(
				'Final close requires live funding'
			);
			p.verifiers[0] = found;
			await connectAgain(p, 0);
			expect(expectSame(p, 'released')).to.be.a('string');
		});

		it('and is written before its peer reads the close: a stop there leaves nothing to undo', async () => {
			const p = await pair();
			p.managers[1].initiateShutdown(p.channelId, p.closeScripts[1]);
			p.link.hold({ from: 1, name: 'SHUTDOWN' });
			splice(p, 0)();
			await settleLong(p);
			p.stores[0].finalSimpleCloseStep = (): never => {
				throw new Error('no power');
			};
			p.link.clearRules();
			p.link.release();
			await settleLong(p);
			expect(attemptOf(p, 0).aborted).to.be.a('string');
			p.crash(0, { reopen: true });
			await connectAgain(p, 0, 'after the depth');
			const [a, b] = p.stores.map((store) => store.loadFinalSimpleClose(p.id)!);
			expect(a.localTransaction).to.equal(b.peerTransaction);
			expect(b.localTransaction).to.equal(a.peerTransaction);
		});
	});

	describe("the other side's switch to an asset", () => {
		const pair = async (): Promise<IRatedPair> => {
			const p = await ratedPair(s, { rules: NONE, fundingSigner: 'sign' });
			agreeOnTerms(p);
			return p;
		};
		for (const switching of ROLES)
			for (const read of [0, 1, 2, 3])
				it(`of the ${switching}, after ${read} of its messages: the switch ends and the close goes on`, async () => {
					const p = await pair();
					const S = p[switching];
					const C = (1 - S) as 0 | 1;
					const closing = await cross(p, {
						begin: () =>
							void startConversion(p.managers[S], p.channelId, {
								reference: Buffer.alloc(8, 0x31)
							}).catch(() => undefined),
						closer: C,
						script: p.closeScripts[C],
						read,
						first: S
					});
					expect(closing).to.include({ ok: true });
					expectClosed(p);
					expect(switchOf(p.managers[S], p.id)).to.equal(undefined);
				});

		for (const closing of ['giver', 'taker'] as const)
			it(`closed by its ${closing} after each message with which the two sign it: the close goes on, or is refused and the switch goes on`, async () => {
				expect(
					await closeWhileSigning(
						async () => ({ p: await pair() }),
						closing,
						({ p }) => expectClosed(p)
					)
				).to.deep.equal(WHILE_SIGNING[closing]);
			});

		it('closed by its giver, whose wallet is signing it for release: the signature is not used, and the close goes on', async () => {
			const p = await pair();
			await closeWhileWalletSigns(p);
			expectClosed(p);
		});

		/** The opener gives, and so signs for release first. */
		const [GIVER, TAKER] = [0, 1] as const;
		const close = (
			p: IRatedPair
		): ReturnType<IRatedPair['managers'][0]['initiateShutdown']> =>
			p.managers[TAKER].initiateShutdown(p.channelId, p.closeScripts[TAKER]);
		const REFUSAL = {
			ok: false,
			code: ChannelErrorCode.BUSY,
			error:
				'This channel cannot close while a switch of it is being signed; try again in three minutes'
		};
		const released = (p: IRatedPair): boolean[] =>
			p.managers.map((m) => !!releasedEntry(m, p.id));

		for (const [when, held] of [
			['before the giver has our commitment_signed', 'COMMITMENT_SIGNED'],
			['when the giver has released it', 'TX_SIGNATURES']
		])
			it(`signed by us, ${when}: our close is refused, sends nothing, and the switch goes through`, async () => {
				const p = await pair();
				p.link.hold(held);
				void startConversion(p.managers[GIVER], p.channelId, {
					reference: Buffer.alloc(8, 0x31)
				}).catch(() => undefined);
				await settleLong(p);
				expect(p.link.held.map((m) => m.from)).to.include(
					held === 'TX_SIGNATURES' ? GIVER : TAKER
				);
				const sent = p.link.sent.length;
				expect(close(p)).to.deep.include(REFUSAL);
				await settleLong(p);
				expect(p.link.sent).to.have.length(sent);
				expect(p.stores[TAKER].loadFinalSimpleClose(p.id)).to.equal(null);
				expect(released(p)).to.deep.equal([held === 'TX_SIGNATURES', false]);
				p.link.clearRules();
				p.link.release();
				await settleLong(p);
				expect(released(p)).to.deep.equal([true, true]);
			});

		it('signed by us, until the giver has given it up: our close is taken then', async () => {
			// Its wallet does not sign for release.
			const p = await ratedPair(s, { rules: NONE });
			await toPhase(p, 'P7b');
			expect(close(p)).to.deep.include(REFUSAL);
			p.link.clearRules();
			p.link.release();
			await settleLong(p);
			expect(switchOf(p.managers[TAKER], p.id)).to.equal(undefined);
			expect(close(p)).to.include({ ok: true });
			await settleLong(p);
			expectClosed(p);
		});

		it('signed by us, though the giver signs late and says nothing more: our close is refused for less than three minutes', async () => {
			const p = await pair();
			const clock = sinon.useFakeTimers({
				now: Date.now(),
				toFake: ['Date', 'setTimeout', 'clearTimeout']
			});
			try {
				const late = ['COMMITMENT_SIGNED', 'TX_SIGNATURES', 'TX_ABORT'];
				p.link.hold((m) => m.from === GIVER && late.includes(m.name));
				void startConversion(p.managers[GIVER], p.channelId, {
					reference: Buffer.alloc(8, 0x31)
				}).catch(() => undefined);
				await settleLong(p);
				let seconds = 0;
				for (; close(p).error === REFUSAL.error; seconds++) {
					// A second before the time for the agreement is over.
					if (seconds === 59) {
						const signature = late.shift();
						p.link.release((m) => m.name === signature);
						await settleLong(p);
					}
					await clock.tickAsync(1000);
					await settleLong(p);
				}
				expect(seconds).to.be.within(60 + 84, 179);
				expect(switchOf(p.managers[TAKER], p.id)).to.equal(undefined);
			} finally {
				clock.restore();
			}
		});

		it('signed by us: a close by force is taken at any time', async () => {
			const p = await ratedPair(s, { rules: NONE });
			await toPhase(p, 'P7b');
			expect(
				p.managers[TAKER].forceClose(p.channelId, p.closeScripts[TAKER])
			).to.include({ ok: true });
		});
	});
});
