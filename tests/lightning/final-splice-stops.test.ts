/**
 * One side of a plain final splice stops at each of its writes, or the
 * connection ends at each message. One side can then keep a splice that the
 * other has not signed or has given up. Nothing is closed by force for it:
 * both end up with one funding on the next connection, and the channel goes
 * on, here with the next splice.
 */
import { expect } from 'chai';
import { lastSpliceWire } from '../../src/lightning/channel/final-splice-transcript';
import { MessageType } from '../../src/lightning/message/types';
import { scratch, type Scratch } from './helpers/channel-type-pairs';
import { conversionInit } from './helpers/conversion-managers';
import {
	expectAgreed,
	losePowerAt,
	payBothWays,
	ratedPair,
	type IRatedPair
} from './helpers/final-rates';
import {
	attemptOf,
	connectAgain,
	expectSame,
	ORDERS,
	startSplice
} from './helpers/final-splice-cut';

const ROLES = ['opener', 'acceptor'] as const;
const STOPS = ['before', 'between the two files', 'after both'] as const;

describe('A plain final splice that is cut off', function () {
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

	for (const starter of ROLES)
		for (const stopped of ROLES)
			it(`by the ${starter}, when the ${stopped} stops at each write until it has signed`, async () => {
				for (const where of STOPS) {
					let p = await pair();
					let writes = 0;
					for (let signed = false; !signed; writes++)
						// Until both have agreed to all of it nothing depends on the order.
						for (const order of writes < 11 ? ORDERS.slice(0, 1) : ORDERS) {
							const label = `${where} write ${writes + 1}, ${order}`;
							const power = losePowerAt(p, p[stopped], writes + 1, where, [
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
							await connectAgain(p, p[stopped], order);
							expect(!!expectSame(p, label), label).to.equal(signed);
							if (signed) p = await pair();
						}
					expect(writes, where).to.be.above(11);
					await payBothWays(p);
				}
			});

	for (const starter of ROLES)
		it(`by the ${starter}, when the connection ends at each message`, async () => {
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
