/**
 * The opener of a plain final channel changes its commitment feerate while
 * the channel lives, under mainnet's rules: what the update meets on the way,
 * and what becomes of it when a message or a side is lost.
 */
import { expect } from 'chai';
import type { FinalOpeningAuthority } from '../../src/lightning/storage/final-opening-authority';
import { scratch, type Scratch } from './helpers/channel-type-pairs';
import {
	adoptBoth,
	convertAgain,
	fundEraSplice,
	ERA_SPLICE_OUT,
	lockRun,
	outcome
} from './helpers/conversion-lock';
import {
	agreeOnTerms,
	conversionInit,
	startConversion,
	track,
	type IConversionPair,
	type WireMatch
} from './helpers/conversion-managers';
import { settleLong } from './helpers/conversion-two-exits';
import { records } from './helpers/final-network';
import {
	expectAgreed,
	feerateOf,
	offer,
	payBothWays,
	ratedPair,
	restartBoth,
	rowOf,
	setRate,
	type IRatedPair
} from './helpers/final-rates';

const ROUND: { from: 'opener' | 'acceptor'; name: string }[] = [
	{ from: 'opener', name: 'UPDATE_FEE' },
	{ from: 'opener', name: 'COMMITMENT_SIGNED' },
	{ from: 'acceptor', name: 'REVOKE_AND_ACK' },
	{ from: 'acceptor', name: 'COMMITMENT_SIGNED' },
	{ from: 'opener', name: 'REVOKE_AND_ACK' }
];
const sinkPeers = {
	sendToPeer: (): void => undefined,
	getPeer: (): undefined => undefined,
	recyclePeer: (): void => undefined,
	disconnectPeer: (): void => undefined
};

describe('A fee update of a plain final channel', function () {
	this.timeout(120_000);
	let s: Scratch;
	before((): void => {
		conversionInit();
	});
	beforeEach((): void => {
		s = scratch('final-fee-');
	});
	afterEach((): void => s.release());

	/** The messages since `from`, as `<opener|acceptor> <name>`. */
	const wire = (p: IRatedPair, from = 0): string[] =>
		p.link.sent
			.slice(from)
			.map(
				(m): string => (m.from === p.opener ? 'opener ' : 'acceptor ') + m.name
			);

	it('takes five messages, and payments pass both ways across it', async () => {
		const p = await ratedPair(s);
		expectAgreed(p, 253);
		for (const rate of [2500, 317, 1000]) {
			const from = p.link.sent.length;
			expect(setRate(p, rate)).to.include({ ok: true });
			await p.settle();
			expect(wire(p, from)).to.deep.equal(
				ROUND.map((m): string => m.from + ' ' + m.name)
			);
			expectAgreed(p, rate);
			await payBothWays(p);
			expectAgreed(p, rate);
		}
		expect(p.errors).to.deep.equal([[], []]);
	});

	for (const { from, name } of ROUND)
		it(`survives the loss of the ${from}'s ${name}, over a reconnect and over a restart of both`, async () => {
			const p = await ratedPair(s);
			const cut = (): void =>
				p.link.cutAt({
					from: from === 'opener' ? p.opener : p.acceptor,
					name
				} as WireMatch);
			cut();
			expect(setRate(p, 1000)).to.include({ ok: true });
			await p.settle();
			expect(p.link.connected, 'cut').to.equal(false);
			await p.reconnect();
			await p.settle();
			expectAgreed(p, 1000, 0, 'reconnected');
			await payBothWays(p);
			// The same with a payment of the acceptor on the way to meet it.
			cut();
			expect(setRate(p, 2000)).to.include({ ok: true });
			const { id, preimage, error } = offer(p, p.acceptor);
			expect(error).to.equal(undefined);
			await p.settle();
			expect(p.link.connected, 'cut').to.equal(false);
			await restartBoth(p);
			expectAgreed(p, 2000, 1, 'restarted');
			expect(
				p.managers[p.opener].fulfillHtlc(p.channelId, id, preimage)
			).to.include({ ok: true });
			await p.settle();
			expectAgreed(p, 2000);
			await payBothWays(p);
			expect(p.errors).to.deep.equal([[], []]);
		});

	/**
	 * Side i loses power at its `nth` write of the channel from now on: when
	 * the signer's file has it and the wallet's has not, or right after both
	 * have it. Nothing this side does later goes out or is kept.
	 */
	function losePowerAt(
		p: IRatedPair,
		i: 0 | 1,
		nth: number,
		where: 'between the two files' | 'after both'
	): { lost: boolean } {
		const store = p.stores[i] as unknown as {
			openingAuthority: FinalOpeningAuthority;
			updateFinalLedger(...args: unknown[]): unknown;
		};
		const signer = store.openingAuthority;
		const write = signer.commitLifecycleEntry.bind(signer);
		const change = store.updateFinalLedger.bind(store);
		const power = { lost: false };
		let writes = 0;
		const off = (): never => {
			power.lost = true;
			(p.managers[i] as unknown as { peerManager: unknown }).peerManager =
				sinkPeers;
			throw new Error('no power');
		};
		signer.commitLifecycleEntry = (slot, value): void => {
			if (power.lost) off();
			write(slot, value);
			if (!slot.startsWith('update/')) return;
			writes++;
			if (where === 'between the two files' && writes === nth) off();
		};
		store.updateFinalLedger = (...args): unknown => {
			if (power.lost) off();
			const before = writes;
			const result = change(...args);
			if (where === 'after both' && before < nth && writes >= nth) off();
			return result;
		};
		return power;
	}

	for (const role of ['opener', 'acceptor'] as const)
		for (const where of ['between the two files', 'after both'] as const)
			it(`survives a stop of the ${role} at each of its writes, ${where}`, async () => {
				const p = await ratedPair(s);
				let writes = 0;
				for (let lost = true, rate = 1000; lost; rate += 500) {
					// Up and down, each a quarter or more from the last.
					const to = rate % 1000 ? 500 : 2000;
					const power = losePowerAt(p, p[role], writes + 1, where);
					setRate(p, to);
					// A payment each way crosses the round.
					const ours = offer(p, p.opener);
					const theirs = offer(p, p.acceptor);
					await p.settle();
					({ lost } = power);
					if (lost) writes++;
					p.crash(p[role], { reopen: true });
					await p.reconnect();
					await p.settle();
					const label = `write ${writes}, ${to}`;
					// The opener may have stopped before it had its own payment, and
					// a side that had no power left offers none.
					const open = [
						...p.stores.map(
							(st) => st.loadFinalUpdateStatus(p.id)!.htlcs.length
						)
					];
					expect(open[0], label).to.equal(open[1]);
					expectAgreed(p, to, open[0], label);
					for (const [i, { id, preimage, error }] of [
						[p.acceptor, ours],
						[p.opener, theirs]
					] as const) {
						const held = p.stores[i]
							.loadFinalUpdateStatus(p.id)!
							.htlcs.some(
								(h): boolean => h.offeredBy === 'peer' && h.id === id
							);
						if (!held) {
							expect(error, label + ' was never taken').to.not.equal(undefined);
							continue;
						}
						expect(
							p.managers[i].fulfillHtlc(p.channelId, id, preimage),
							label
						).to.include({ ok: true });
						await p.settle();
					}
					expectAgreed(p, to, 0, label);
				}
				expect(writes, 'writes of a round').to.be.at.least(4);
				await payBothWays(p);
			});

	it("is only the opener's to send", async () => {
		const p = await ratedPair(s);
		const from = p.link.sent.length;
		expect(setRate(p, 1000, p.acceptor)).to.include({ ok: false });
		expect(feerateOf(p, p.acceptor)).to.deep.equal({
			channelId: p.id,
			feeratePerKw: 253
		});
		expect(feerateOf(p, p.opener)).to.include({ feeratePerKw: 253 });
		expect(feerateOf(p, p.opener)!.highestFeeratePerKw).to.be.above(2500);
		await p.settle();
		expect(wire(p, from)).to.deep.equal([]);
		expectAgreed(p, 253);
	});

	describe('and a close', () => {
		for (const closer of ['acceptor', 'opener'] as const)
			it(`goes on when the ${closer} starts it behind the update`, async () => {
				const p = await ratedPair(s);
				expect(setRate(p, 1000)).to.include({ ok: true });
				const i = p[closer];
				p.managers[i].initiateShutdown(p.channelId, p.closeScripts[i]);
				await settleLong(p);
				// A round that is under way refuses the opener's close: it asks again.
				expect(
					p.managers[i].initiateShutdown(p.channelId, p.closeScripts[i])
				).to.include({ ok: true });
				await settleLong(p);
				for (const store of p.stores)
					expect(
						store.finalSimpleCloseTransactions(p.id),
						'the closing transactions'
					).to.have.length.above(0);
			});

		// The base took the update and the close never came to its end.
		for (const rules of [true, false])
			it(`is refused behind our own shutdown, ${
				rules ? 'under' : 'without'
			} the rules, and the close completes`, async () => {
				const p = await ratedPair(s, {
					rules: { opener: rules, acceptor: rules }
				});
				expect(
					p.managers[p.opener].initiateShutdown(
						p.channelId,
						p.closeScripts[p.opener]
					)
				).to.include({ ok: true });
				const from = p.link.sent.length;
				const refused = setRate(p, 1000);
				expect(refused).to.include({ ok: false, admissionRejected: true });
				expect(refused.error).to.match(/shutdown forbids/);
				expect(feerateOf(p, p.opener), 'nothing to follow').to.equal(undefined);
				await settleLong(p);
				expect(wire(p, from)).to.not.include('opener UPDATE_FEE');
				for (const store of p.stores) {
					expect(store.loadFinalUpdateStatus(p.id)!.pending).to.equal(null);
					expect(store.finalSimpleCloseTransactions(p.id)).to.have.length.above(
						0
					);
				}
				expect(p.errors).to.deep.equal([[], []]);
			});
	});

	describe('and a splice', () => {
		const spliceOf = (p: IRatedPair, i: 0 | 1): string =>
			outcome((): void =>
				p.managers[i].startFinalSplice(p.channelId, ERA_SPLICE_OUT)
			);
		const lastAttempt = (
			p: IConversionPair,
			i: 0 | 1
		): ReturnType<IConversionPair['stores'][0]['loadFinalSpliceAttempts']>[0] =>
			p.stores[i].loadFinalSpliceAttempts(p.id).at(-1)!;

		it('that the acceptor starts at the same moment: the connection is made again, once, and both go on', async () => {
			const p = await ratedPair(s);
			expect(setRate(p, 1000)).to.include({ ok: true });
			expect(spliceOf(p, p.acceptor)).to.equal('ok');
			await p.settle();
			expect(p.recycled[p.opener], 'the opener asked for it').to.have.length(1);
			expect(p.recycled[p.acceptor]).to.have.length(0);
			await p.reconnect();
			await settleLong(p);
			expectAgreed(p, 1000);
			expect(p.recycled[p.opener]).to.have.length(1);
			await payBothWays(p);
			// The acceptor starts its splice again.
			await fundEraSplice({ p }, 'again', ERA_SPLICE_OUT, p.acceptor);
			expect(p.recycled).to.deep.equal([[p.nodeIds[p.acceptor]], []]);
			// Not refused, as it was before.
			expect(p.errors[p.opener].join()).to.not.match(/quiescent/);
		});

		it('without the rules: both wait for the next connection, as before', async () => {
			const p = await ratedPair(s, {
				rules: { opener: false, acceptor: false }
			});
			expect(setRate(p, 1000)).to.include({ ok: true });
			expect(spliceOf(p, p.acceptor)).to.equal('ok');
			await p.settle();
			expect(p.recycled).to.deep.equal([[], []]);
			p.disconnect();
			await p.reconnect();
			await settleLong(p);
			expectAgreed(p, 1000);
		});

		it('of our own: nothing is sent until it is adopted, and the splice keeps the rate', async () => {
			const p = await ratedPair(s);
			expect(setRate(p, 1000)).to.include({ ok: true });
			await p.settle();
			expect(spliceOf(p, p.opener)).to.equal('ok');
			expect(feerateOf(p, p.opener)).to.deep.equal({
				channelId: p.id,
				feeratePerKw: 1000
			});
			expect(setRate(p, 2000)).to.include({ ok: false });
			await settleLong(p);
			expect(lastAttempt(p, p.opener).funded).to.be.a('string');
			// Funded, it waits for its locks.
			for (const i of [p.opener, p.acceptor])
				expect(feerateOf(p, i)).to.deep.equal({
					channelId: p.id,
					feeratePerKw: 1000
				});
		});
	});

	it('the listing has the rate of the commitment that stands: ours changes when the peer has signed it', async () => {
		const p = await ratedPair(s);
		const listed = (): (number | undefined)[] =>
			[p.opener, p.acceptor].map((i) => rowOf(p, i).feeratePerKw);
		const rates: unknown[] = [];
		p.link.hold((): boolean => true);
		const next = async (name: string): Promise<void> => {
			const { seq } = p.link.held[0];
			p.link.clearRules();
			p.link.hold((m): boolean => m.seq !== seq);
			p.link.release((m): boolean => m.seq === seq);
			await p.settle();
			expect(p.link.delivered.at(-1)!.name).to.equal(name);
			rates.push([name, ...listed()]);
		};
		expect(listed()).to.deep.equal([253, 253]);
		expect(setRate(p, 1000)).to.include({ ok: true });
		await p.settle();
		rates.push(['sent', ...listed()]);
		for (const name of [
			'UPDATE_FEE',
			'COMMITMENT_SIGNED',
			'REVOKE_AND_ACK',
			'COMMITMENT_SIGNED',
			'REVOKE_AND_ACK'
		])
			await next(name);
		expect(rates).to.deep.equal([
			['sent', 253, 253],
			['UPDATE_FEE', 253, 253],
			// The opener signed the acceptor's commitment at the new rate.
			['COMMITMENT_SIGNED', 253, 1000],
			['REVOKE_AND_ACK', 253, 1000],
			// The acceptor signed the opener's.
			['COMMITMENT_SIGNED', 1000, 1000],
			['REVOKE_AND_ACK', 1000, 1000]
		]);
		p.link.clearRules();
		p.link.release();
		await p.settle();
		expectAgreed(p, 1000);
	});

	it('the listing has the rate of the funding that stands while a splice waits for its locks', async () => {
		const p = await ratedPair(s);
		expect(setRate(p, 1000)).to.include({ ok: true });
		await p.settle();
		await fundEraSplice({ p }, 'a funded splice');
		for (const i of [0, 1] as const)
			expect(rowOf(p, i).feeratePerKw).to.equal(1000);
		// An earlier version's opener, or a call by hand, changes both fundings.
		expect(setRate(p, 2000)).to.include({ ok: true });
		await settleLong(p);
		for (const i of [0, 1] as const)
			expect(rowOf(p, i).feeratePerKw).to.equal(2000);
	});

	describe('and a conversion', () => {
		it('that the acceptor starts at the same moment: the update goes through, and the attempt ends', async () => {
			const p = await ratedPair(s);
			agreeOnTerms(p);
			const from = p.link.sent.length;
			// The update is on the way until the terms are too.
			p.link.hold((m): boolean => m.from === p.opener);
			expect(setRate(p, 1000)).to.include({ ok: true });
			const start = track(
				startConversion(p.managers[p.acceptor], p.channelId, {
					reference: Buffer.alloc(8, 0x31)
				})
			);
			await settleLong(p);
			expect(wire(p, from)).to.deep.equal([
				'opener UPDATE_FEE',
				'opener COMMITMENT_SIGNED',
				'acceptor conversion_terms',
				'opener conversion_reply'
			]);
			p.link.clearRules();
			p.link.release();
			await settleLong(p);
			expect(start.settled).to.equal(true);
			expect(start.error).to.equal(undefined);
			expect(rowOf(p, p.acceptor).conversion).to.include({
				state: 'withdrawn',
				reason: 'Asset conversion requires a quiescent channel'
			});
			expectAgreed(p, 1000);
			await payBothWays(p);
		});

		it('an asset channel keeps its rate and takes no update; back from it, the same opener changes it again', async () => {
			const asset = await lockRun(s, 'plain', {});
			const p = asset.p as IRatedPair;
			for (const store of p.stores) records().turnOnMainnetRules(store);
			const other = (1 - p.opener) as 0 | 1;
			await adoptBoth(asset);
			for (const i of [0, 1] as const) {
				expect(rowOf(p, i)).to.include({ auxiliary: true, feeratePerKw: 253 });
				expect(feerateOf(p, i)).to.deep.equal({
					channelId: p.id,
					feeratePerKw: 253
				});
			}
			const { r2: plain } = await convertAgain(asset, ' back');
			await adoptBoth(plain);
			expect(feerateOf(p, other)).to.deep.equal({
				channelId: p.id,
				feeratePerKw: 253
			});
			expect(feerateOf(p, p.opener)!.highestFeeratePerKw).to.be.above(253);
			expect(setRate(p, 1000)).to.include({ ok: true });
			await settleLong(p);
			for (const i of [0, 1] as const)
				expect(rowOf(p, i).feeratePerKw).to.equal(1000);
		});
	});

	describe('a splice whose own feerate is below 253', () => {
		const at = (feerate: number): typeof ERA_SPLICE_OUT => ({
			...ERA_SPLICE_OUT,
			feerate
		});
		it('is not started and not taken under the rules', async () => {
			const p = await ratedPair(s, {
				rules: { opener: false, acceptor: true }
			});
			expect(
				outcome((): void =>
					p.managers[p.acceptor].startFinalSplice(p.channelId, at(252))
				)
			).to.match(/below 253/);
			p.managers[p.opener].startFinalSplice(p.channelId, at(252));
			await settleLong(p);
			expect(
				p.stores.map((st): unknown =>
					st.loadFinalSpliceAttempts(p.id).some((a): boolean => !!a.funded)
				)
			).to.deep.equal([false, false]);
			// Both go on without it.
			await payBothWays(p);
			await fundEraSplice({ p }, 'at 253', at(253), p.opener);
		});

		it('is taken without the rules, as before', async () => {
			const p = await ratedPair(s, {
				rules: { opener: false, acceptor: false }
			});
			await fundEraSplice({ p }, 'at 252', at(252), p.opener);
		});
	});
});
