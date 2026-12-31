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
			const late = p[role];
			const power = losePowerAt(p, late, 13, 'before', ['splice/']);
			await startSplice(p, 0);
			expect(power.lost).to.equal(true);
			p.crash(late, { reopen: true });
			setEraProvider(p);
			// An earlier version does not see that its peer lacks its signature.
			const { finalSplice } = p.managers[late] as unknown as {
				finalSplice: { keptByPeer?(): boolean };
			};
			finalSplice.keptByPeer = (): boolean => false;
			return { p, late, other: (1 - late) as 0 | 1 };
		}
		const isLate = (m: { from: number; name: string }): boolean =>
			m.name === 'COMMITMENT_SIGNED';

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
		losePowerAt(p, 1, 13, 'before', ['splice/']);
		await startSplice(p, 0);
		p.crash(1, { reopen: true });
		await connectAgain(p, 1);
		expect(expectSame(p, 'ended')).to.equal(undefined);
		const mark = p.link.sent.length;
		await payBothWays(p);
		expect(names(p, mark).join()).to.not.include('TX_ABORT');
		expect(p.errors).to.deep.equal([[], []]);
	});
});
