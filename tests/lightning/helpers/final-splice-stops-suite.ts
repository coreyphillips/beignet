/**
 * The tests of `tests/lightning/final-splice-stops-1.test.ts` and
 * `-2.test.ts`, one file for each side that starts the splice.
 */
import { expect } from 'chai';
import { lastSpliceWire } from '../../../src/lightning/channel/final-splice-transcript';
import { MessageType } from '../../../src/lightning/message/types';
import { scratch, type Scratch } from './channel-type-pairs';
import { conversionInit } from './conversion-managers';
import {
	expectAgreed,
	losePowerAt,
	payBothWays,
	ratedPair,
	type IRatedPair
} from './final-rates';
import {
	attemptOf,
	connectAgain,
	expectSame,
	ORDERS,
	startSplice
} from './final-splice-cut';

type Role = 'opener' | 'acceptor';
/** The write that puts the last of the two tx_complete on record. */
const AGREED = 12;

/**
 * One side stops at each of its writes, or the connection ends at each message.
 * One side can then keep a splice that the other has not signed or has given
 * up. Nothing is closed by force for it: both end up with one funding on the
 * next connection, and the channel goes on, here with the next splice.
 */
export function describeStops(starter: Role): void {
	describe(`A plain final splice that the ${starter} starts and that is cut off`, function () {
		this.timeout(300_000);
		let s: Scratch;
		before((): void => {
			conversionInit();
		});
		beforeEach((): void => {
			s = scratch('final-splice-stops-');
		});
		afterEach((): void => s.release());
		const pair = (): Promise<IRatedPair> =>
			ratedPair(s, { rules: { opener: false, acceptor: false } });

		for (const stopped of ['opener', 'acceptor'] as const)
			for (const [where, from] of [
				// The files are then as after the write ahead of it.
				['before', AGREED],
				['between the two files', AGREED],
				['after both', 1]
			] as const)
				it(`when the ${stopped} stops at each write until it has signed: ${where}`, async () => {
					let p = await pair();
					let splices = 0;
					for (let write = from, signed = false; !signed; write++)
						// Until they agree nothing depends on the order of the messages.
						for (const order of write < AGREED || where !== 'after both'
							? ORDERS.slice(0, 1)
							: ORDERS) {
							const label = `write ${write}, ${order}`;
							const power = losePowerAt(p, p[stopped], write, where, [
								'splice/'
							]);
							await startSplice(p, p[starter]);
							expect(power.lost, label).to.equal(true);
							p.crash(p[stopped], { reopen: true });
							const attempt = attemptOf(p, p[stopped]);
							signed =
								!!attempt &&
								attempt.aborted === undefined &&
								!!lastSpliceWire(attempt, true, MessageType.COMMITMENT_SIGNED);
							expect(signed && write < AGREED, label).to.equal(false);
							await connectAgain(p, p[stopped], order);
							expect(!!expectSame(p, label), label).to.equal(signed);
							// Each splice on record makes the next one slower.
							if (signed || ++splices % 5 === 0) p = await pair();
						}
					await payBothWays(p);
				});

		it('when the connection ends at each message', async () => {
			let p = await pair();
			let ended = 0;
			for (let nth = 1, cut = true; cut; nth++) {
				let n = 0;
				cut = false;
				p.link.cutAt((): boolean => ++n === nth && (cut = true));
				await startSplice(p, p[starter]);
				await connectAgain(p, 0);
				if (expectSame(p, `message ${nth}`)) p = await pair();
				else ended++;
			}
			expect(ended).to.be.above(9);
			expectAgreed(p, 253);
			await payBothWays(p);
		});
	});
}
