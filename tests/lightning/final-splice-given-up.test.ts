/**
 * A plain final splice that one side gave up and the other still signs. The
 * side that gave it up says so with tx_abort, as BOLT 2 asks, and no channel
 * is closed for it. A splice that a side has signed for release is another
 * matter: it goes through, whatever the peer lacks.
 */
import { expect } from 'chai';
import { lastSpliceWire } from '../../src/lightning/channel/final-splice-transcript';
import { decodeChannelReestablishMessage } from '../../src/lightning/message/channel-reestablish';
import { MessageType } from '../../src/lightning/message/types';
import { scratch, type Scratch } from './helpers/channel-type-pairs';
import { expectClosed, sentOf } from './helpers/close-messages';
import {
	ERA_SPLICE_OUT,
	fundEraSplice,
	setEraProvider
} from './helpers/conversion-lock';
import { conversionInit } from './helpers/conversion-managers';
import { settleLong } from './helpers/conversion-two-exits';
import {
	expectAgreed,
	losePowerAt,
	offer,
	payBothWays,
	ratedPair,
	type IRatedPair
} from './helpers/final-rates';
import {
	attemptOf,
	connectAgain,
	expectSame,
	startSplice
} from './helpers/final-splice-cut';

const ROLES = ['opener', 'acceptor'] as const;
const REESTABLISH = 'CHANNEL_REESTABLISH';

describe('A plain final splice that one side gave up', function () {
	this.timeout(120_000);
	let s: Scratch;
	before((): void => {
		conversionInit();
	});
	beforeEach((): void => {
		s = scratch('final-splice-given-up-');
	});
	afterEach((): void => s.release());
	const pair = (): Promise<IRatedPair> =>
		ratedPair(s, { rules: { opener: false, acceptor: false } });
	const isLate = (m: { name: string }): boolean =>
		m.name === 'COMMITMENT_SIGNED';
	/** What went out since `from`, but for what starts each connection. */
	const names = (p: IRatedPair, from: number): string[] =>
		p.link.sent
			.slice(from)
			.filter(({ name }) => !name.startsWith('CHANNEL_'))
			.map((m) => m.from + ':' + m.name);

	describe('is not one that a side has signed for release', () => {
		for (const starter of ROLES)
			for (const where of ['between the two files', 'after both'] as const)
				it(`by the ${starter}: it goes through after a stop at the release, ${where}, though the peer lacks our commitment_signed`, async () => {
					// The side that did not start it signs for release first.
					const role = starter === 'opener' ? 'acceptor' : 'opener';
					const p = await pair();
					const [first, second] = [p[role], p[starter]];
					p.link.drop({ from: first, name: 'COMMITMENT_SIGNED' });
					const power = losePowerAt(p, first, 16, where, ['splice/']);
					await startSplice(p, second);
					expect(power.lost).to.equal(true);
					p.crash(first, { reopen: true });
					expect(
						lastSpliceWire(
							attemptOf(p, first),
							true,
							MessageType.TX_SIGNATURES
						),
						'its last write is the release'
					).to.not.equal(undefined);
					const mark = p.link.sent.length;
					await connectAgain(p, first);
					const asked = decodeChannelReestablishMessage(
						p.link.sent
							.slice(mark)
							.find((m) => m.from === second && m.name === REESTABLISH)!
							.payload,
						{ finalTaproot: true }
					);
					expect(asked.nextFundingRetransmitFlags).to.equal(1);
					expect(names(p, mark).join()).to.not.include('TX_ABORT');
					expect(expectSame(p, 'released')).to.be.a('string');
				});

		it('nor one that the peer has signed for release, which an earlier version gave up: we do not go on as if it were unnamed', async () => {
			const p = await pair();
			p.link.hold({ from: 1, name: 'TX_SIGNATURES' });
			await startSplice(p, 0);
			// An earlier version did that where its server did not answer.
			(
				p.managers[0] as unknown as {
					finalSplice: {
						session(id: string): { abort(why: string, send: boolean): unknown };
					};
				}
			).finalSplice
				.session(p.id)
				.abort('Refused splice negotiation', true);
			p.link.clearRules();
			expect(
				lastSpliceWire(attemptOf(p, 1), true, MessageType.TX_SIGNATURES)
			).to.not.equal(undefined);
			const mark = p.link.sent.length;
			p.disconnect();
			await p.reconnect();
			await settleLong(p);
			const named = p.link.sent
				.slice(mark)
				.find((m) => m.from === 1 && m.name === REESTABLISH)!;
			expect(
				decodeChannelReestablishMessage(named.payload, { finalTaproot: true })
					.nextFundingRetransmitFlags
			).to.equal(0);
			expect(
				p.link.sent.slice(mark).filter((m) => m.from === 0)
			).to.have.length(1, 'only its own channel_reestablish');
			expect(p.ready(0)).to.equal(false);
		});
	});

	it('and whose signature comes again before the peer has answered is not answered twice', async () => {
		const p = await pair();
		// The server of the side that signs first says that the funding is spent.
		const [found] = p.verifiers;
		p.verifiers[1] = async (): Promise<'spent-or-missing'> =>
			'spent-or-missing';
		p.link.hold({ from: 0, name: 'TX_ABORT' });
		const mark = p.link.sent.length;
		await startSplice(p, 0);
		const signed = p.link.sent
			.slice(mark)
			.find((m) => m.from === 0 && isLate(m))!;
		p.managers[1].handleMessage(
			p.nodeIds[0],
			MessageType.COMMITMENT_SIGNED,
			signed.payload
		);
		await settleLong(p);
		p.link.clearRules();
		p.link.release();
		await settleLong(p);
		expect(sentOf(p, mark, 'TX_ABORT')).to.deep.equal([
			'1:TX_ABORT',
			'0:TX_ABORT'
		]);
		expect(expectSame(p, 'ended')).to.equal(undefined);
		p.verifiers[1] = found;
		await fundEraSplice({ p }, 'again', ERA_SPLICE_OUT, 1);
	});

	describe('and that a peer of an earlier version signs on the next connection', () => {
		interface ILate {
			p: IRatedPair;
			/** Stopped with all agreed, and signs like an earlier version. */
			late: 0 | 1;
			/** Has signed, and gives up at the next connection. */
			other: 0 | 1;
		}
		async function signsLate(role: (typeof ROLES)[number]): Promise<ILate> {
			const p = await pair();
			// After a payment no connection repeats the channel_ready.
			await payBothWays(p);
			const late = p[role];
			const power = losePowerAt(p, late, 13, 'before', ['splice/']);
			await startSplice(p, 0);
			expect(power.lost).to.equal(true);
			p.crash(late, { reopen: true });
			// What it said without power counts for nothing.
			p.errors[late].length = 0;
			setEraProvider(p);
			// An earlier version does not see that its peer lacks its signature,
			// and does not end the splice for a close.
			const { finalSplice } = p.managers[late] as unknown as {
				finalSplice: { keptByPeer?(): boolean; endForClose?(): Promise<void> };
			};
			finalSplice.keptByPeer = (): boolean => false;
			finalSplice.endForClose = async (): Promise<void> => undefined;
			return { p, late, other: (1 - late) as 0 | 1 };
		}
		for (const role of ROLES)
			it(`the ${role}: the other answers with tx_abort, and both go on`, async () => {
				const { p, late, other } = await signsLate(role);
				const mark = p.link.sent.length;
				await p.reconnect();
				await settleLong(p);
				expect(names(p, mark)).to.deep.equal([
					`${late}:COMMITMENT_SIGNED`,
					`${other}:TX_ABORT`,
					`${late}:TX_ABORT`
				]);
				expect(p.errors).to.deep.equal([[], []]);
				expect(expectSame(p, 'late')).to.equal(undefined);
				await payBothWays(p);
				await fundEraSplice({ p }, 'again', ERA_SPLICE_OUT, other);
			});

		it('starts no other before the peer has given it up too', async () => {
			const { p, late, other } = await signsLate('acceptor');
			p.link.hold({ from: late, name: 'TX_ABORT' });
			await p.reconnect();
			await settleLong(p);
			expect(() =>
				p.managers[other].startFinalSplice(p.channelId, ERA_SPLICE_OUT)
			).to.throw('Previous splice abort is incomplete');
			p.link.clearRules();
			p.link.release();
			await settleLong(p);
			await fundEraSplice({ p }, 'again', ERA_SPLICE_OUT, other);
		});

		it('does not wait for that on another connection', async () => {
			const { p, late, other } = await signsLate('acceptor');
			p.link.drop({ from: late, name: 'TX_ABORT' });
			await p.reconnect();
			await settleLong(p);
			expect(p.link.dropped.at(-1)!.name).to.equal('TX_ABORT');
			p.link.clearRules();
			p.disconnect();
			await p.reconnect();
			await settleLong(p);
			await fundEraSplice({ p }, 'again', ERA_SPLICE_OUT, other);
		});

		it('sends our close, which the peer could not read, once more', async () => {
			const { p, late, other } = await signsLate('acceptor');
			p.link.hold(isLate);
			await p.reconnect();
			await settleLong(p);
			const mark = p.link.sent.length;
			expect(
				p.managers[other].initiateShutdown(p.channelId, p.closeScripts[other])
			).to.include({ ok: true });
			await settleLong(p);
			expect(p.errors[late].join()).to.include(
				'Final close requires live funding'
			);
			p.link.clearRules();
			p.link.release();
			await settleLong(p);
			expectClosed(p);
			const told = `${other}:SHUTDOWN`;
			expect(sentOf(p, mark, 'SHUTDOWN')).to.deep.equal([
				told,
				told,
				`${late}:SHUTDOWN`
			]);
		});

		it('takes a payment of ours that the peer could not read, on another connection', async () => {
			const { p, late, other } = await signsLate('acceptor');
			p.link.hold(isLate);
			await p.reconnect();
			await settleLong(p);
			expect(p.link.held.map((m) => m.from)).to.deep.equal([late]);
			p.link.clearRules();
			p.link.hold({ from: other, name: 'UPDATE_ADD_HTLC' });
			expect(offer(p, other).error).to.equal(undefined);
			p.link.release(isLate);
			await settleLong(p);
			expect(p.recycled[other]).to.deep.equal([p.nodeIds[late]]);
			p.link.clearRules();
			p.link.lose();
			await p.reconnect();
			await settleLong(p);
			expectAgreed(p, 253, 1);
			await payBothWays(p);
		});
	});

	it('leaves the signatures of a payment alone', async () => {
		const p = await pair();
		await payBothWays(p);
		losePowerAt(p, 1, 13, 'before', ['splice/']);
		await startSplice(p, 0);
		p.crash(1, { reopen: true });
		p.errors[1].length = 0;
		const mark = p.link.sent.length;
		await connectAgain(p, 1);
		expect(expectSame(p, 'ended')).to.equal(undefined);
		expect(names(p, mark)).to.deep.equal(['1:TX_ABORT']);
		await payBothWays(p);
		expect(sentOf(p, mark, 'TX_ABORT')).to.have.length(1);
		expect(p.errors).to.deep.equal([[], []]);
	});
});
