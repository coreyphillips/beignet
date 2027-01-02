/**
 * A node pays its own invoice, out over one channel and in over another, and
 * the peer between them sells on the way: units for bitcoin, bitcoin for
 * units, or units of another asset. One record knows both ways, and either
 * both have happened or neither.
 */
import { expect } from 'chai';
import {
	AuxiliaryPaymentError,
	InvalidRequestError,
	PaymentDirection,
	PaymentStatus,
	type IPaymentInfo
} from '../../src/lightning/node/types';
import {
	deserializePaymentInfo,
	serializePaymentInfo
} from '../../src/lightning/storage/serialization';
import { scratch, type Scratch } from './helpers/channel-type-pairs';
import { conversionInit } from './helpers/conversion-managers';
import {
	AMOUNT,
	ASSETS,
	CARRIER,
	FEE,
	UNITS,
	itselfWorld,
	type IItselfWorld,
	type Invoice,
	type ISwapOptions,
	type Kind
} from './helpers/itself-world';

const WAYS: [Kind, Kind][] = [
	['bitcoin', 'gold'],
	['gold', 'bitcoin'],
	['gold', 'silver']
];
/** What P answers with where it does not sell: temporary_channel_failure. */
const NOT_SENT_ON = 0x1007;
/** What this node answers with where it does not take it. */
const NOT_TAKEN = 0x400f;

describe('A payment of a node to itself', function () {
	this.timeout(240_000);
	let s: Scratch;
	let w: IItselfWorld;
	before(async () => {
		conversionInit();
		s = scratch('pay-itself-');
		w = await itselfWorld(s);
	});
	after(() => {
		w?.close();
		s.release();
	});
	beforeEach(() => {
		w.ends.length = 0;
		w.sellsNothing = false;
		w.worth = (told: bigint): unknown => told;
	});

	const recordOf = (hash: Buffer): IPaymentInfo => w.W.getPayment(hash)!;
	/** What one way of it carries. */
	const leg = (kind: Kind, msat: bigint): Record<string, unknown> => ({
		channelId: w.ids[kind],
		msat: kind === 'bitcoin' ? msat : CARRIER,
		...(kind !== 'bitcoin' && {
			units: [{ assetId: ASSETS[kind], units: UNITS }]
		})
	});
	const wentOut = (from: Kind): Record<string, unknown> => ({
		out: leg(from, AMOUNT + FEE),
		feeMsat: FEE
	});
	const both = (from: Kind, to: Kind): Record<string, unknown> => ({
		...wentOut(from),
		in: leg(to, AMOUNT)
	});
	/** What is in the channels once it is done. */
	const moved = (before: bigint[], from: Kind, to: Kind): bigint[] => {
		const now = [...before];
		const kinds = Object.keys(w.ids);
		now[kinds.indexOf(from)] -= from === 'bitcoin' ? AMOUNT + FEE : CARRIER;
		now[kinds.indexOf(to)] += to === 'bitcoin' ? AMOUNT : CARRIER;
		return now;
	};
	/** It was given up, and everything is where it was. */
	const failed = (
		hash: Buffer,
		before: bigint[],
		from: Kind,
		where: 'out' | 'in',
		code?: number,
		source?: number
	): void => {
		const r = recordOf(hash);
		expect([
			r.status,
			r.direction,
			r.itself,
			r.failureCode,
			r.failureSourceIndex,
			r.failureReason !== undefined
		]).to.deep.equal([
			PaymentStatus.FAILED,
			PaymentDirection.OUTGOING,
			{ ...wentOut(from), failed: where },
			code,
			source,
			code === undefined
		]);
		expect(w.has()).to.deep.equal(before);
		expect(w.ends).to.deep.equal([['payment:failed', hash.toString('hex')]]);
		w.settled();
	};

	/** How long the row of a payment is. */
	const size = (payment: IPaymentInfo): number =>
		JSON.stringify(serializePaymentInfo(payment)).length;

	for (const [from, to] of WAYS)
		it(`gives ${from} for ${to}, and one record says both`, async () => {
			const before = w.has();
			const hash = w.swap(from, to);
			// What the guardians are told to keep room for.
			const settled = w.W['settledPaymentMutation'](recordOf(hash));
			const room = size(
				(settled as unknown as { payment: IPaymentInfo }).payment
			);
			// On disk before anything leaves, with what is still to come in.
			const stored = w.wallets[0].store.loadPayment(hash.toString('hex'))!;
			const { due, ...itself } = stored.itself!;
			expect([stored.status, stored.direction, itself]).to.deep.equal([
				PaymentStatus.PENDING,
				PaymentDirection.OUTGOING,
				wentOut(from)
			]);
			expect(due!.units).to.equal(to !== 'bitcoin');
			const waited = w.W.waitForPayment(hash);
			await w.pump();
			expect(await waited).to.equal(recordOf(hash));
			for (const r of [
				recordOf(hash),
				w.wallets[0].store.loadPayment(hash.toString('hex'))!
			])
				expect([r.status, r.direction, r.itself]).to.deep.equal([
					PaymentStatus.COMPLETED,
					PaymentDirection.OUTGOING,
					both(from, to)
				]);
			// Marked by what carried it out, and its invoice by what came in.
			expect([
				recordOf(hash).auxiliary,
				w.W.getInvoice(hash.toString('hex'))!.auxiliary
			]).to.deep.equal([
				from === 'bitcoin' ? undefined : true,
				to === 'bitcoin' ? undefined : true
			]);
			const most = (1n << 64n) - 1n;
			const way = { channelId: w.ids[to], msat: most, lost: true as const };
			const units = [{ assetId: ASSETS.gold, units: most }];
			expect(
				size({
					...recordOf(hash),
					itself: { ...recordOf(hash).itself!, in: { ...way, units } },
					settledHtlcs: [`${w.ids[to]}:${most}`]
				})
			).to.be.at.most(room);
			expect(w.has()).to.deep.equal(moved(before, from, to));
			expect(w.ends).to.deep.equal([['payment:itself', hash.toString('hex')]]);
			expect(w.W['htlcPaymentMap'].size, 'left behind').to.equal(0);
			w.settled();
		});

	it('comes back where the peer does not sell', async () => {
		w.sellsNothing = true;
		for (const [from, to] of WAYS) {
			w.ends.length = 0;
			const before = w.has();
			const hash = w.swap(from, to);
			const waited = w.W.waitForPayment(hash).catch(
				(why: Error) => why.message
			);
			await w.pump();
			expect(await waited).to.equal(`Payment failed (code ${NOT_SENT_ON})`);
			failed(hash, before, from, 'in', NOT_SENT_ON, 0);
		}
	});

	it('comes back where this node does not take it', async () => {
		w.worth = (): unknown => undefined;
		for (const from of ['bitcoin', 'gold'] as const) {
			w.ends.length = 0;
			const before = w.has();
			const hash = w.swap(from, 'silver');
			await w.pump();
			failed(hash, before, from, 'in', NOT_TAKEN, 1);
		}
	});

	it('has not left where its channel does not take it', async () => {
		const before = w.has();
		const sent = w.sent.length;
		const much = 400_000_000n;
		const { status, failureReason, itself } = recordOf(
			w.swap('bitcoin', 'gold', {
				change: ({ hops }) => void (hops[0].amountToForwardMsat = much)
			})
		);
		expect([status, itself]).to.deep.equal([
			PaymentStatus.FAILED,
			{
				out: { channelId: w.ids.bitcoin, msat: much },
				feeMsat: much - AMOUNT,
				failed: 'out'
			}
		]);
		expect(failureReason).to.match(/insufficient/i);
		expect(w.nodes[0].errors.splice(0)).to.deep.equal([failureReason]);
		w.ends.length = 0;
		// The peer is away.
		for (const { node } of w.nodes)
			for (const other of [w.W, w.P])
				node.getChannelManager().handlePeerDisconnected(other.getNodeId());
		let invoice!: Invoice;
		expect(() =>
			w.swap('gold', 'bitcoin', { told: (made) => void (invoice = made) })
		).to.throw(AuxiliaryPaymentError, 'The channel did not take the HTLC');
		const r = recordOf(invoice.paymentHash);
		expect([r.status, r.itself]).to.deep.equal([
			PaymentStatus.FAILED,
			{ ...wentOut('gold'), failed: 'out' }
		]);
		expect(w.ends).to.deep.equal([
			['payment:failed', invoice.paymentHash.toString('hex')]
		]);
		expect(w.sent.length).to.equal(sent);
		await w.meet();
		expect(w.has()).to.deep.equal(before);
		w.settled();
	});

	it('is for an open invoice of its own, out and in by one HTLC', async () => {
		const sent = w.sent.length;
		const before = w.has();
		const hexOf = ({ paymentHash }: Invoice): string =>
			paymentHash.toString('hex');
		const NO_INVOICE = /^A payment to this node itself is for an open invoice/;
		const NO_LOOP = /^A payment to this node itself goes out to a peer/;
		const refused: [RegExp, Parameters<IItselfWorld['swap']>][] = [
			[NO_INVOICE, ['bitcoin', 'gold', { invoice: { hold: true } }]],
			...(
				[
					(invoice): void => void w.W['invoices'].delete(hexOf(invoice)),
					(invoice): void => {
						w.W.getInvoice(hexOf(invoice))!.createdAt -= 1_000_000;
					},
					({ paymentHash }): void => w.W.failPayment(paymentHash)
				] as ((invoice: Invoice) => void)[]
			).map((told): [RegExp, Parameters<IItselfWorld['swap']>] => [
				NO_INVOICE,
				['bitcoin', 'gold', { told }]
			]),
			...(
				[
					({ hops }): void => void hops.shift(),
					({ hops }): void => {
						hops[1].pubkey = hops[0].pubkey;
					},
					(_, whole): void => {
						whole.total *= 2n;
					}
				] as NonNullable<ISwapOptions['change']>[]
			).map((change): [RegExp, Parameters<IItselfWorld['swap']>] => [
				NO_LOOP,
				['gold', 'bitcoin', { change }]
			])
		];
		for (const [i, [why, way]] of refused.entries()) {
			expect(() => w.swap(...way), `case ${i}`).to.throw(
				InvalidRequestError,
				why
			);
			expect([w.sent.length, ...w.has()]).to.deep.equal([sent, ...before]);
		}
		// Units leave only by a host that sends in parts.
		const host = w.W['auxiliaryChannels'] as { sendInParts?: boolean };
		host.sendInParts = false;
		let invoice!: Invoice;
		const told = (made: Invoice): void => void (invoice = made);
		expect(() => w.swap('gold', 'bitcoin', { told })).to.throw(
			AuxiliaryPaymentError,
			'takes units only out of a channel'
		);
		host.sendInParts = true;
		// It is as open as it was, and can be paid now.
		expect(recordOf(invoice.paymentHash).direction).to.equal(
			PaymentDirection.INCOMING
		);
		w.ends.length = 0;
		w.swap('gold', 'bitcoin', { of: invoice });
		// Once: not while it is under way, and not when it is paid.
		const again = (): unknown => w.swap('bitcoin', 'gold', { of: invoice });
		expect(again).to.throw('Payment already in flight for this invoice');
		await w.pump();
		expect(again).to.throw('Payment already completed for this invoice');
		expect(w.has()).to.deep.equal(moved(before, 'gold', 'bitcoin'));
		// Nor after it came back.
		w.sellsNothing = true;
		const back = w.swap('bitcoin', 'gold', { told });
		await w.pump();
		expect(recordOf(back).status).to.equal(PaymentStatus.FAILED);
		expect(again).to.throw(InvalidRequestError, NO_INVOICE);
		w.settled();
	});

	it('sends nothing where its record cannot be written', async () => {
		const sent = w.sent.length;
		const before = w.has();
		const own = w.W as unknown as { commitMutations?: () => boolean };
		for (const from of ['bitcoin', 'gold'] as const) {
			let invoice!: Invoice;
			own.commitMutations = (): boolean => false;
			expect(() =>
				w.swap(from, 'silver', { told: (made) => void (invoice = made) })
			).to.throw(/^Could not persist the .*payment.*; nothing was sent/);
			delete own.commitMutations;
			const r = recordOf(invoice.paymentHash);
			expect([r.status, r.direction, r.itself]).to.deep.equal([
				PaymentStatus.PENDING,
				PaymentDirection.INCOMING,
				undefined
			]);
			expect([w.sent.length, ...w.has()]).to.deep.equal([sent, ...before]);
			expect(w.W['htlcPaymentMap'].size).to.equal(0);
		}
		expect(w.ends).to.deep.equal([]);
		w.settled();
	});

	it('has not left where this node stopped before it did', async () => {
		for (const from of ['bitcoin', 'gold'] as const) {
			const before = w.has();
			const sent = w.sent.length;
			let invoice!: Invoice;
			const own = w.W as unknown as Record<string, unknown>;
			// Its record is on disk, and nothing after it.
			const stop = (): never => {
				own.commitMutations = (): boolean => false;
				own.persistPayment = (): void => undefined;
				throw new Error('Stopped');
			};
			own.addProfileHtlc = stop;
			w.W.getChannelManager().addHtlc = stop;
			expect(() =>
				w.swap(from, 'silver', { told: (made) => void (invoice = made) })
			).to.throw('Stopped');
			w.restart(0);
			const hash = invoice.paymentHash;
			expect(w.wallets[0].store.loadPayment(hash.toString('hex'))!.itself).to
				.exist;
			expect(w.sent.length).to.equal(sent);
			await w.meet();
			// Units at once, and bitcoin as any payment that never left.
			if (from === 'bitcoin') {
				recordOf(hash).createdAt -= 11 * 60_000;
				w.W['scanStuckPayments']();
			}
			const r = recordOf(hash);
			expect([r.status, r.itself], from).to.deep.equal([
				PaymentStatus.FAILED,
				{ ...wentOut(from), failed: 'out' }
			]);
			expect(w.has()).to.deep.equal(before);
			w.settled();
		}
	});

	it('tells the gate for units that go out what it is', async () => {
		const asked: unknown[] = [];
		w.W.setAuxiliaryPaymentGate((payment) => {
			asked.push([
				payment.toItself,
				payment.amountMsat,
				payment.routeAmountMsat
			]);
			return 'Not today';
		});
		const before = w.has();
		let invoice!: Invoice;
		expect(() =>
			w.swap('gold', 'bitcoin', { told: (made) => void (invoice = made) })
		).to.throw(AuxiliaryPaymentError, 'Not today');
		w.W.setAuxiliaryPaymentGate(undefined);
		expect(asked).to.deep.equal([[true, AMOUNT, AMOUNT + FEE]]);
		expect(w.has()).to.deep.equal(before);
		// The gate said no before anything was written: the invoice is open.
		w.swap('gold', 'bitcoin', { of: invoice });
		await w.pump();
		expect(recordOf(invoice.paymentHash).status).to.equal(
			PaymentStatus.COMPLETED
		);
	});

	it('stays refused without the word for it', async () => {
		const before = w.has();
		const sent = w.sent.length;
		const options = {};
		expect(() => w.swap('gold', 'bitcoin', { options })).to.throw(
			AuxiliaryPaymentError,
			'An asset payment is not sent to an invoice of this node'
		);
		expect(w.sent.length).to.equal(sent);
		const hash = w.swap('bitcoin', 'gold', { options });
		await w.pump();
		const r = recordOf(hash);
		expect([r.status, r.itself, r.failureCode]).to.deep.equal([
			PaymentStatus.FAILED,
			undefined,
			NOT_TAKEN
		]);
		expect(w.has()).to.deep.equal(before);
		w.settled();
	});

	it('takes what comes in once, and nothing after it came back', async () => {
		for (const sellsNothing of [false, true]) {
			w.sellsNothing = sellsNothing;
			let invoice!: Invoice;
			const hash = w.swap('gold', 'bitcoin', {
				told: (made) => void (invoice = made)
			});
			await w.pump();
			const was = serializePaymentInfo(recordOf(hash));
			const before = w.has();
			w.ends.length = 0;
			// The peer sends another for the same hash, with the same secret.
			w.P.sendPaymentToRoute(
				{
					hops: [
						{
							pubkey: Buffer.from(w.W.getNodeId(), 'hex'),
							shortChannelId: Buffer.alloc(8, 1),
							amountToForwardMsat: AMOUNT,
							outgoingCltvValue: 144
						}
					]
				},
				hash,
				144,
				invoice.paymentSecret
			);
			await w.pump();
			expect(w.P.getPayment(hash)).to.include({
				status: PaymentStatus.FAILED,
				failureCode: NOT_TAKEN
			});
			expect(serializePaymentInfo(recordOf(hash))).to.deep.equal(was);
			expect(w.has()).to.deep.equal(before);
			expect(w.ends).to.deep.equal([]);
			w.settled();
		}
	});

	it('is under way while the peer has it, and not failed by a clock', async () => {
		for (const [from, to] of WAYS) {
			w.ends.length = 0;
			const before = w.has();
			const start = w.sent.length;
			const hash = w.swap(from, to);
			// The peer has it, and has sent nothing on.
			await w.pump((): boolean => w.sent.length - start > 4);
			const r = recordOf(hash);
			r.createdAt -= 11 * 60_000;
			// Nor does it take its invoice to know that the preimage is its own.
			const invoice = w.W.getInvoice(hash.toString('hex'))!;
			w.W['invoices'].delete(hash.toString('hex'));
			w.W['scanStuckPayments']();
			const { htlcs, preimage, resolved } = w.W.getOutgoingHtlcs(hash);
			w.W['invoices'].set(hash.toString('hex'), invoice);
			expect([
				r.status,
				htlcs.map(({ state }) => state),
				preimage,
				resolved
			]).to.deep.equal([PaymentStatus.PENDING, ['offered'], undefined, false]);
			await w.pump();
			expect(recordOf(hash).itself).to.deep.equal(both(from, to));
			expect(w.has()).to.deep.equal(moved(before, from, to));
			expect(w.ends).to.deep.equal([['payment:itself', hash.toString('hex')]]);
		}
	});

	it('is kept for as long as the peer has not heard that it was taken', async () => {
		for (const to of ['bitcoin', 'silver'] as const) {
			const before = w.has();
			const hash = w.swap('gold', to);
			const done = (): boolean =>
				recordOf(hash).status === PaymentStatus.COMPLETED;
			await w.pump(done);
			expect(done()).to.equal(true);
			recordOf(hash).completedAt = 1;
			w.W.pruneCompletedPayments();
			w.restart(0);
			await w.meet();
			expect(w.has()).to.deep.equal(moved(before, 'gold', to));
			w.settled();
			// Nor while only the way in is not over.
			const own = w.W as unknown as { owesSettledFulfill?: () => boolean };
			own.owesSettledFulfill = (): boolean => true;
			recordOf(hash).completedAt = 1;
			w.W.pruneCompletedPayments();
			expect(recordOf(hash)).to.not.equal(undefined);
			delete own.owesSettledFulfill;
			w.W.pruneCompletedPayments();
			expect(recordOf(hash)).to.equal(undefined);
		}
	});

	it('has failed once the chain gave back the units that went out', async () => {
		const channel = Buffer.from(w.ids.gold, 'hex');
		for (const heardBy of ['the sweep', 'the watch of the chain']) {
			w.ends.length = 0;
			const hash = w.swap('gold', 'bitcoin');
			const [key] = [...w.W['htlcPaymentMap'].keys()];
			const id = BigInt(key.split(':offered-')[1]);
			const manager = w.W.getChannelManager();
			const gold = (hex: string): boolean => hex === w.ids.gold;
			manager['finalChannelClosing'] = gold;
			const ended = { end: 'timed-out' } as ReturnType<
				typeof manager.assetPaymentsOfferedEnd
			>;
			let over = false;
			manager.assetPaymentsOfferedEnd = (): typeof ended =>
				over ? ended : undefined;
			const logged: string[] = [];
			w.W.on('log', ({ action }) => void logged.push(action));
			const noted = { finalHtlcTimedOut: (): boolean => true };
			const hear = (): void =>
				heardBy === 'the sweep'
					? w.W['scanStuckPayments']()
					: w.W['finalAssetTimedOut'](noted, channel, hash, id);
			const r = recordOf(hash);
			r.createdAt -= 11 * 60_000;
			hear();
			expect(r.status, heardBy).to.equal(PaymentStatus.PENDING);
			over = true;
			hear();
			expect([r.status, r.itself], heardBy).to.deep.equal([
				PaymentStatus.FAILED,
				{ ...wentOut('gold'), failed: 'out' }
			]);
			expect(w.ends).to.deep.equal([['payment:failed', hash.toString('hex')]]);
			expect(logged).to.not.include('asset_part_ended_after_payment');
			// The chain was a stand-in: both start again as they were.
			w.restart(0);
			w.restart(1);
			await w.meet();
			w.settled();
		}
	});

	it('says so where the units that came in were lost on the chain', async () => {
		const hash = w.swap('bitcoin', 'gold');
		await w.pump(
			(): boolean => recordOf(hash).status === PaymentStatus.COMPLETED
		);
		const [channel, id] = recordOf(hash).settledHtlcs![0].split(':');
		const manager = w.W.getChannelManager();
		manager.auxiliaryClaimsLost = (): ReturnType<
			typeof manager.auxiliaryClaimsLost
		> => [
			{
				channelId: Buffer.from(channel, 'hex'),
				htlcId: BigInt(id),
				paymentHash: hash
			}
		];
		w.ends.length = 0;
		w.W['failAssetReceiptsLostOnChain']();
		const { in: into, ...out } = both('bitcoin', 'gold');
		const lost = { ...out, in: { ...(into as object), lost: true } };
		expect(recordOf(hash).itself).to.deep.equal(lost);
		// The peer learned the preimage, and takes what went out.
		await w.pump();
		w.W['reconcileOutgoingPreimage'](
			hash,
			w.W['preimages'].get(hash.toString('hex'))!
		);
		const r = recordOf(hash);
		expect([r.status, r.itself]).to.deep.equal([PaymentStatus.FAILED, lost]);
		expect(w.ends).to.deep.equal([['payment:failed', hash.toString('hex')]]);
		expect(w.W['htlcPaymentMap'].size).to.equal(0);
		const row = serializePaymentInfo(r);
		expect(
			deserializePaymentInfo(JSON.parse(JSON.stringify(row)))
		).to.deep.include({ itself: lost, status: PaymentStatus.FAILED });
	});

	// A stop after every fifth message, each way from another one on.
	for (const [n, [from, to]] of WAYS.entries())
		it(`gives ${from} for ${to} or nothing, whenever both stop`, async () => {
			const first = w.sent.length;
			w.swap(from, to);
			await w.pump();
			const messages = w.sent.length - first;
			expect(messages).to.be.greaterThan(8);
			const paid: boolean[] = [];
			for (let heard = 2 * n; heard < messages; heard += 5) {
				const before = w.has();
				const start = w.sent.length;
				w.ends.length = 0;
				const hash = w.swap(from, to);
				await w.pump((): boolean => w.sent.length - start > heard);
				w.restart(0);
				w.restart(1);
				await w.meet();
				const r = recordOf(hash);
				const done = r.status === PaymentStatus.COMPLETED;
				paid.push(done);
				const at = `after message ${heard}`;
				expect([r.status, r.itself], at).to.deep.equal(
					done
						? [PaymentStatus.COMPLETED, both(from, to)]
						: [
								PaymentStatus.FAILED,
								{ ...wentOut(from), failed: r.itself!.failed }
						  ]
				);
				if (!done) expect(r.itself!.failed, at).to.be.oneOf(['out', 'in']);
				expect(w.has(), at).to.deep.equal(
					done ? moved(before, from, to) : before
				);
				expect(w.ends, at).to.deep.equal([
					[done ? 'payment:itself' : 'payment:failed', hash.toString('hex')]
				]);
				expect(w.W['htlcPaymentMap'].size, at).to.equal(0);
				w.settled();
			}
			expect(paid).to.include(true);
			expect(paid.slice(paid.indexOf(true))).to.not.include(false);
		});
});
