/**
 * An update of one side of a plain final channel that crosses the start of a
 * splice by the other. The side that starts takes no update while its splice
 * waits, so the side with the update makes the connection again, once. The
 * update goes through, and the splice can be started again. A conversion does
 * not need it, since its terms go first.
 */
import { expect } from 'chai';
import { lastSpliceWire } from '../../src/lightning/channel/final-splice-transcript';
import { MessageType } from '../../src/lightning/message/types';
import { scratch, type Scratch } from './helpers/channel-type-pairs';
import {
	ERA_SPLICE_OUT,
	fundEraSplice,
	setEraProvider,
	startEraSplice
} from './helpers/conversion-lock';
import {
	agreeOnTerms,
	conversionInit,
	startConversion
} from './helpers/conversion-managers';
import { settleLong } from './helpers/conversion-two-exits';
import {
	expectAgreed,
	losePowerAt,
	offer,
	payBothWays,
	ratedPair,
	type IRatedPair
} from './helpers/final-rates';

const NONE = { opener: false, acceptor: false };
const BOTH = { opener: true, acceptor: true };
const ROLES = ['opener', 'acceptor'] as const;
type Update = 'payment' | 'fulfil' | 'fail';

describe('An update that crosses the start of a splice', function () {
	this.timeout(180_000);
	let s: Scratch;
	before((): void => {
		conversionInit();
	});
	beforeEach((): void => {
		s = scratch('final-splice-start-');
	});
	afterEach((): void => s.release());

	interface IStart {
		p: IRatedPair;
		/** The side that starts the splice. */
		starter: 0 | 1;
		/** The side whose update crosses it. */
		other: 0 | 1;
		/** A payment of the starter that is open. */
		open: ReturnType<typeof offer>;
	}
	async function start(
		role: (typeof ROLES)[number],
		rules = NONE
	): Promise<IStart> {
		const p = await ratedPair(s, { rules });
		const starter = p[role];
		const open = offer(p, starter);
		await p.settle();
		expectAgreed(p, 253, 1);
		return { p, starter, other: (1 - starter) as 0 | 1, open };
	}
	const send = ({ p, other, open }: IStart, update: Update): void => {
		const { ok } =
			update === 'payment'
				? { ok: offer(p, other).error === undefined }
				: update === 'fulfil'
				? p.managers[other].fulfillHtlc(p.channelId, open.id, open.preimage)
				: p.managers[other].failHtlc(p.channelId, open.id, Buffer.alloc(292));
		expect(ok, update).to.equal(true);
	};
	const splice = ({ p, starter }: IStart): void =>
		p.managers[starter].startFinalSplice(p.channelId, ERA_SPLICE_OUT);
	/** Nothing is under way on either side, and both take payments and a splice. */
	async function goesOn(
		{ p, starter }: IStart,
		payments: number
	): Promise<void> {
		expectAgreed(p, 253, payments);
		expect([p.ready(0), p.ready(1)]).to.deep.equal([true, true]);
		await payBothWays(p);
		expect(p.broadcasts, 'nothing is closed').to.deep.equal([[], []]);
		await fundEraSplice({ p }, 'again', ERA_SPLICE_OUT, starter);
	}

	for (const role of ROLES)
		for (const update of ['payment', 'fulfil', 'fail'] as const)
			for (const first of ['update', 'splice'] as const)
				it(`by the ${role}, a ${update}, the ${first} first: the connection is made again, once, and both go on`, async () => {
					const c = await start(role, update === 'fail' ? BOTH : NONE);
					const { p, starter, other } = c;
					if (first === 'update') send(c, update);
					splice(c);
					if (first === 'splice') send(c, update);
					await p.settle();
					expect(p.recycled[other]).to.deep.equal([p.nodeIds[starter]]);
					expect(p.recycled[starter]).to.deep.equal([]);
					await p.reconnect();
					await settleLong(p);
					await goesOn(c, update === 'payment' ? 2 : 0);
					expect(p.recycled[other]).to.have.length(1);
					expect(p.recycled[starter]).to.have.length(0);
				});

	for (const who of ['starter', 'other'] as const)
		for (const where of ['between the two files', 'after both'] as const)
			it(`survives a stop of the ${
				who === 'starter' ? 'side that starts' : 'side with the update'
			} at each of its writes, ${where}`, async () => {
				let writes = 0;
				for (let lost = true; lost; ) {
					const c = await start('opener');
					const { p } = c;
					const power = losePowerAt(p, c[who], writes + 1, where, [
						'update/',
						'splice/'
					]);
					for (const step of [
						(): void => send(c, 'payment'),
						(): void => splice(c)
					])
						try {
							step();
						} catch (e) {
							// The side has no power, so its own caller hears of nothing.
							expect(power.lost, String(e)).to.equal(true);
						}
					await p.settle();
					if (!power.lost) {
						await p.reconnect();
						await settleLong(p);
					}
					({ lost } = power);
					if (lost) writes++;
					p.crash(c[who], { reopen: true });
					await p.reconnect();
					await settleLong(p);
					const { htlcs } = p.stores[c.other].loadFinalUpdateStatus(p.id)!;
					expect(htlcs.length, `write ${writes}`).to.be.within(1, 2);
					await goesOn(c, htlcs.length);
				}
				expect(writes).to.be.above(3);
			});

	for (const role of ROLES)
		it(`a splice that is signed goes through when the ${role} stops at a write, though its peer's messages come before the depth`, async () => {
			const signed = (p: IRatedPair): boolean =>
				!!lastSpliceWire(
					p.stores[p[role]].loadFinalSpliceAttempts(p.id).at(-1)!,
					true,
					MessageType.COMMITMENT_SIGNED
				);
			let stops = 0;
			// The writes before these are the construction's, which ends there.
			for (let write = 12, lost = true; lost; write++) {
				const p = await ratedPair(s, { rules: NONE });
				const power = losePowerAt(p, p[role], write, 'after both', ['splice/']);
				await startEraSplice({ p }, ERA_SPLICE_OUT);
				({ lost } = power);
				if (!signed(p)) continue;
				p.crash(p[role], { reopen: true });
				setEraProvider(p);
				await p.reconnect();
				await settleLong(p);
				// The side that is funded first asks for one connection more.
				if (p.recycled.flat().length) await p.reconnect();
				await settleLong(p);
				for (const store of p.stores)
					expect(
						store.loadFinalSpliceAttempts(p.id).at(-1)!.funded,
						`write ${write}`
					).to.be.a('string');
				expect(p.broadcasts.flat()).to.not.deep.equal([]);
				stops++;
			}
			expect(stops).to.be.above(3);
		});

	describe('a conversion does not hang', () => {
		/** The side that starts has no payment open, as a conversion asks. */
		async function idle(role: (typeof ROLES)[number]): Promise<IStart> {
			const c = await start(role);
			send(c, 'fulfil');
			await c.p.settle();
			expectAgreed(c.p, 253);
			agreeOnTerms(c.p);
			return c;
		}
		const convert = ({ p, starter }: IStart): Promise<void> =>
			startConversion(p.managers[starter], p.channelId, {
				reference: Buffer.alloc(8, 0x31)
			});
		const names = (p: IRatedPair, from: number): string[] =>
			p.link.sent.slice(from).map((m) => m.name);

		for (const role of ROLES) {
			it(`by the ${role}: its terms are declined while a payment is under way, and it can start again`, async () => {
				const c = await idle(role);
				const { p } = c;
				const from = p.link.sent.length;
				send(c, 'payment');
				await convert(c);
				await settleLong(p);
				expect(names(p, from)).to.include('conversion_reply');
				expect(names(p, from)).to.not.include('STFU');
				expectAgreed(p, 253, 1);
				expect(p.recycled).to.deep.equal([[], []]);
				expect(p.errors).to.deep.equal([[], []]);
			});

			it(`by the ${role}: once its terms are agreed, the other side offers no payment`, async () => {
				const c = await idle(role);
				const { p, other } = c;
				p.link.hold((m): boolean => m.name === 'STFU');
				await convert(c);
				await settleLong(p);
				expect(p.link.held.map((m) => m.name)).to.deep.equal(['STFU']);
				expect(offer(p, other).error).to.equal(
					'A conversion of this channel is in progress'
				);
			});
		}
	});
});
