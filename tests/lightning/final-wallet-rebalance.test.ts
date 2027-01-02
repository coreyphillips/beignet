/**
 * A wallet with an ordinary channel and a plain final one to the same peer
 * pays itself over the two: sats go from either into the other, also into a
 * final channel that the peer opened alone and in which this wallet has none.
 * And what the caller is told before such a payment leaves.
 */
import { expect } from 'chai';
import { OutputStatus, OutputType } from '../../src/lightning/chain/types';
import { ChannelState } from '../../src/lightning/channel/types';
import { sha256 } from '../../src/lightning/crypto/provider';
import { MessageType } from '../../src/lightning/message/types';
import type { LightningNode } from '../../src/lightning/node/lightning-node';
import {
	PaymentDirection,
	PaymentStatus,
	type IPaymentInfo,
	type IRebalanceResult
} from '../../src/lightning/node/types';
import { scratch, type Scratch } from './helpers/channel-type-pairs';
import { conversionInit } from './helpers/conversion-managers';
import { existingNodes, type IExistingNodes } from './helpers/existing-wallet';

type Options = Parameters<LightningNode['rebalanceChannel']>[0];

describe('A payment to oneself over a final channel', function () {
	this.timeout(240_000);
	let s: Scratch;
	let live: IExistingNodes;
	/** Side 0 opened it alone. */
	let final: string;
	before((): void => {
		conversionInit();
	});
	beforeEach(async (): Promise<void> => {
		s = scratch('rebalance-');
		live = await existingNodes(s);
		live.pay(0, 100_000);
		await live.pump();
		live.upgrade(0);
		live.upgrade(1);
		await live.meet();
		final = await live.openFinal(600_000);
	});
	afterEach((): void => {
		live.close();
		s.release();
	});

	const nodeOf = (i: 0 | 1): LightningNode => live.nodes[i].node;
	const bytes = (id: string): Buffer => Buffer.from(id, 'hex');
	/** What side i has in the ordinary channel and in the final one, in msat. */
	const has = (i: 0 | 1): bigint[] =>
		[live.id, final].map(
			(id) => nodeOf(i).getChannel(bytes(id))!.localBalanceMsat
		);
	/** Both sides say the same of both channels, and nobody had an error. */
	const agree = (): void => {
		live.agree();
		for (const id of [live.id, final]) {
			const [mine, theirs] = ([0, 1] as const).map(
				(i) => nodeOf(i).getChannel(bytes(id))!
			);
			expect([mine.localBalanceMsat, mine.remoteBalanceMsat]).to.deep.equal([
				theirs.remoteBalanceMsat,
				theirs.localBalanceMsat
			]);
		}
	};
	const adds = (): number =>
		live.sent.filter(({ type }) => type === MessageType.UPDATE_ADD_HTLC).length;
	/** Side i pays itself, and the messages go back and forth until it is over. */
	const ask = (
		i: 0 | 1,
		from: string,
		to: string,
		sats: number,
		more: Partial<Options> = {}
	): Promise<IRebalanceResult> =>
		nodeOf(i).rebalanceChannel({
			fromChannelId: bytes(from),
			toChannelId: bytes(to),
			amountSats: BigInt(sats),
			maxFeeSats: 10n,
			...more
		});
	const move = async (
		...payment: Parameters<typeof ask>
	): Promise<IRebalanceResult> => {
		const over = ask(...payment);
		over.catch((): void => undefined);
		await live.pump();
		return over;
	};
	const refused = async (...payment: Parameters<typeof ask>): Promise<Error> =>
		move(...payment).then(
			(): never => {
				throw new Error('It was paid');
			},
			(error: Error): Error => error
		);

	/** Side 0 keeps what comes in, until the function that this returns is called. */
	const holdIncoming = (): (() => void) => {
		const peer = nodeOf(0);
		const take = peer['handleIncomingHtlc'].bind(peer);
		const kept: Parameters<typeof take>[] = [];
		peer['handleIncomingHtlc'] = (...htlc): void => void kept.push(htlc);
		return (): void => {
			peer['handleIncomingHtlc'] = take;
			for (const htlc of kept) take(...htlc);
		};
	};

	it('goes into a channel that the peer opened alone, where this side has nothing', async () => {
		expect(has(1)).to.deep.equal([100_000_000n, 0n]);
		const { amountMsat, feeMsat, hops, paymentHash } = await move(
			1,
			live.id,
			final,
			12_000
		);
		expect([amountMsat, hops]).to.deep.equal([12_000_000n, 2]);
		expect(Number(feeMsat)).to.be.within(1, 10_000);
		expect(has(1)).to.deep.equal([88_000_000n - feeMsat, 12_000_000n]);
		const paid = nodeOf(1).getPayment(paymentHash)!;
		expect([paid.direction, paid.status]).to.deep.equal([
			PaymentDirection.OUTGOING,
			PaymentStatus.COMPLETED
		]);
		agree();

		// And back out of it, all but what it has to keep there.
		const back = await move(1, final, live.id, 5_000);
		expect(has(1)).to.deep.equal([
			93_000_000n - feeMsat,
			7_000_000n - back.feeMsat
		]);
		agree();
	});

	it('goes out of the channel that this side opened, and into it again', async () => {
		const out = await move(0, final, live.id, 50_000);
		expect(has(0)).to.deep.equal([350_000_000n, 550_000_000n - out.feeMsat]);
		const back = await move(0, live.id, final, 20_000);
		expect(has(0)).to.deep.equal([
			330_000_000n - back.feeMsat,
			570_000_000n - out.feeMsat
		]);
		agree();
	});

	it('is one record with both ways, and neither sent nor received', async () => {
		const told: string[] = [];
		for (const event of [
			'payment:sent',
			'payment:received',
			'payment:itself',
			'invoice:settled'
		] as const)
			nodeOf(1).on(event, (): void => void told.push(event));
		const { paymentHash, feeMsat } = await move(1, live.id, final, 12_000);
		expect(nodeOf(1).getPayment(paymentHash)!.itself).to.deep.equal({
			out: { channelId: live.id, msat: 12_000_000n + feeMsat },
			in: { channelId: final, msat: 12_000_000n },
			feeMsat
		});
		expect(told).to.deep.equal(['payment:itself']);
	});

	it('says the hash once the way is known, and before anything leaves', async () => {
		const told: unknown[] = [];
		const before = adds();
		const { paymentHash } = await move(1, live.id, final, 12_000, {
			onPaymentHash: (hash: Buffer): void => {
				// Not sent yet: what it is known by is this node's own invoice.
				told.push([
					hash.toString('hex'),
					adds() - before,
					nodeOf(1).getPayment(hash)?.direction
				]);
			}
		});
		expect(told).to.deep.equal([
			[paymentHash.toString('hex'), 0, PaymentDirection.INCOMING]
		]);

		// No way at this price: nobody is told a hash.
		const why = await refused(1, live.id, final, 12_000, {
			maxFeeSats: 0n,
			onPaymentHash: (): void => void told.push('asked')
		});
		expect(why.message).to.match(/^Rebalance fee \d+ msat exceeds cap 0 msat$/);
		expect(told).to.have.length(1);
	});

	it('sends nothing where the caller could not keep the hash', async () => {
		const before = [adds(), ...has(1)];
		let told: Buffer | undefined;
		const why = await refused(1, live.id, final, 12_000, {
			onPaymentHash: (hash: Buffer): void => {
				told = hash;
				throw new Error('The disk is full');
			}
		});
		expect(why.message).to.equal('The disk is full');
		expect([adds(), ...has(1)]).to.deep.equal(before);
		expect(nodeOf(1).getPayment(told!)?.direction).to.equal(
			PaymentDirection.INCOMING
		);
		// The next one is as if that had not been.
		await move(1, live.id, final, 12_000);
		expect(has(1)[1]).to.equal(12_000_000n);
		agree();
	});

	it('is found by its hash after a stop at any message: paid, or nothing moved', async () => {
		const first = live.sent.length;
		const { feeMsat } = await move(1, live.id, final, 1_000);
		const messages = live.sent.length - first;
		expect(messages).to.be.greaterThan(12);
		const paid: boolean[] = [];
		for (let heard = 0; heard < messages; heard++) {
			const [out, into] = has(1);
			const start = live.sent.length;
			let told!: Buffer;
			ask(1, live.id, final, 1_000, {
				onPaymentHash: (hash: Buffer): void => void (told = hash)
			}).catch((): void => undefined);
			await live.pump((): boolean => live.sent.length - start > heard);
			live.restart(0);
			live.restart(1);
			await live.meet();
			const { direction, status } = nodeOf(1).getPayment(told)!;
			paid.push(status === PaymentStatus.COMPLETED);
			const done = paid[heard];
			expect([direction, status], `after message ${heard}`).to.deep.equal([
				PaymentDirection.OUTGOING,
				done ? PaymentStatus.COMPLETED : PaymentStatus.FAILED
			]);
			expect(has(1), `after message ${heard}`).to.deep.equal(
				done ? [out - 1_000_000n - feeMsat, into + 1_000_000n] : [out, into]
			);
			expect(nodeOf(1)['htlcPaymentMap'].size, 'left behind').to.equal(0);
			agree();
		}
		// A peer that comes back with it, and not yet with the other channel,
		// gives it back. Once it has sent it on it is paid.
		const sentOn = paid.indexOf(true);
		expect(sentOn).to.be.within(0, 6);
		expect(paid.slice(sentOn)).to.not.include(false);
	});

	it('is due as before where what came in could not be written down', async () => {
		const own = nodeOf(1);
		const commit = own['commitMutations'].bind(own);
		own['commitMutations'] = (label, ...more): boolean =>
			label !== 'final channel receive settlement' && commit(label, ...more);
		let id!: string;
		const onPaymentHash = (told: Buffer): void =>
			void (id = told.toString('hex'));
		ask(1, live.id, final, 12_000, { onPaymentHash }).catch(
			(): void => undefined
		);
		const due = own.getPayment(bytes(id))!.itself!.due!;
		await live.pump();
		own['commitMutations'] = commit;
		const state = (): unknown[] => {
			const node = nodeOf(1);
			const { status, itself, completedAt, settledHtlcs } = node.getPayment(
				bytes(id)
			)!;
			return [
				[status, itself!.due, itself!.in, completedAt, settledHtlcs],
				[
					node['preimages'].has(id),
					node.getChannelManager()['_knownPreimages'].has(id),
					node['paymentSecrets'].has(id)
				]
			];
		};
		const errors = live.nodes[1].errors.splice(0);
		expect([errors.length, ...state()]).to.deep.equal([
			1,
			[PaymentStatus.PENDING, due, undefined, undefined, undefined],
			[false, false, true]
		]);
		expect(has(1)[1]).to.equal(0n);
		live.restart(1);
		await live.meet();
		const [record, where] = state();
		expect((record as unknown[]).slice(0, 3)).to.deep.equal([
			PaymentStatus.COMPLETED,
			undefined,
			{ channelId: final, msat: 12_000_000n }
		]);
		expect(where).to.deep.equal([true, true, false]);
		expect(has(1)[1]).to.equal(12_000_000n);
		agree();
	});

	it('is taken on the chain where the peer closes the channel before the fulfil', async () => {
		const manager = nodeOf(1).getChannelManager() as unknown as {
			fulfillHtlc: () => unknown;
		};
		manager.fulfillHtlc = (): unknown => ({
			ok: false,
			actions: [],
			error: 'Stopped'
		});
		const before = has(0)[0];
		let hash!: Buffer;
		ask(1, live.id, final, 12_000, {
			onPaymentHash: (told: Buffer): void => void (hash = told)
		}).catch((): void => undefined);
		await live.pump();
		const record = (): IPaymentInfo => nodeOf(1).getPayment(hash)!;
		const { status, itself, settledHtlcs } = record();
		expect([status, itself!.in]).to.deep.equal([
			PaymentStatus.COMPLETED,
			{ channelId: final, msat: 12_000_000n }
		]);
		const hex = hash.toString('hex');
		expect([
			nodeOf(1)['preimages'].has(hex),
			nodeOf(1).getChannelManager()['_knownPreimages'].has(hex)
		]).to.deep.equal([true, true]);
		live.restart(1);
		// It is for the HTLC that the record lists, and for a completed one.
		const id = BigInt(settledHtlcs![0].split(':')[1]);
		const owed = (htlcId = id): Buffer | undefined =>
			nodeOf(1)['owedFinalPreimage'](final, htlcId, hash);
		expect(sha256(owed()!)).to.deep.equal(hash);
		expect(owed(id + 1n)).to.equal(undefined);
		record().status = PaymentStatus.FAILED;
		expect(owed()).to.equal(undefined);
		record().status = PaymentStatus.COMPLETED;

		nodeOf(0).forceCloseChannel(bytes(final), bytes('0014' + '11'.repeat(20)));
		await live.mine(8);
		const shown = [...live.chain.confirmed.values()].filter(({ tx }) =>
			tx.ins.some(({ witness }) =>
				witness.some((e) => e.length === 32 && sha256(e).equals(hash))
			)
		);
		expect(shown.length, 'the claim').to.equal(1);
		// The peer has the preimage from there, and takes what went out.
		await live.meet();
		await live.pump();
		expect(has(0)[0] - before).to.equal(12_000_000n + itself!.feeMsat);
		expect(record().status).to.equal(PaymentStatus.COMPLETED);
	});

	it('is under way for as long as a peer holds it, and not failed by a clock', async () => {
		// Side 1 knows the preimage from the start: the invoice is its own.
		const seen: unknown[] = [];
		for (const [from, to] of [
			[live.id, final],
			[final, live.id]
		]) {
			const sats = from === final ? 2_000 : 12_000;
			const before = has(1);
			const sent = adds();
			let told!: Buffer;
			const over = ask(1, from, to, sats, {
				onPaymentHash: (hash: Buffer): void => void (told = hash)
			});
			over.catch((): void => undefined);
			// The peer has it, and does not send it on yet.
			const sendOn = holdIncoming();
			await live.pump();
			expect(adds() - sent, 'sent on').to.equal(1);

			const payment = nodeOf(1).getPayment(told)!;
			payment.createdAt -= 11 * 60_000;
			nodeOf(1)['scanStuckPayments']();
			const { htlcs, preimage, resolved } = nodeOf(1).getOutgoingHtlcs(told);
			seen.push([
				payment.status,
				htlcs.map(({ state }) => state),
				preimage !== undefined,
				resolved
			]);

			sendOn();
			await live.pump();
			const { feeMsat } = await over;
			expect(nodeOf(1)['htlcPaymentMap'].size, 'left behind').to.equal(0);
			const moved = BigInt(sats) * 1000n;
			const out = from === final ? 1 : 0;
			before[out] -= moved + feeMsat;
			before[1 - out] += moved;
			expect(has(1)).to.deep.equal(before);
		}
		const underWay = [PaymentStatus.PENDING, ['offered'], false, false];
		expect(seen).to.deep.equal([underWay, underWay]);
		agree();
	});

	it('has failed once the chain has given back what went out', async () => {
		let told!: Buffer;
		const over = ask(1, live.id, final, 12_000, {
			onPaymentHash: (hash: Buffer): void => void (told = hash)
		});
		over.catch((): void => undefined);
		holdIncoming();
		await live.pump();
		// The channel went to the chain with it, and its timeout is final there.
		const [{ channelId, htlcId }] = nodeOf(1).getOutgoingHtlcs(told).htlcs;
		const manager = nodeOf(1).getChannelManager();
		manager.getChannel(channelId)!['_state'].state = ChannelState.FORCE_CLOSED;
		manager.getMonitor = ((id: Buffer) =>
			id.equals(channelId)
				? {
						getTrackedOutputs: () => [
							{
								outputType: OutputType.OFFERED_HTLC,
								htlcId,
								paymentHash: told,
								status: OutputStatus.IRREVOCABLY_RESOLVED,
								amount: 12_000n
							}
						]
				  }
				: undefined) as typeof manager.getMonitor;
		nodeOf(1)['handleOnChainOutputResolved'](
			channelId,
			OutputType.OFFERED_HTLC,
			told,
			htlcId
		);
		const { failureReason, status } = nodeOf(1).getPayment(told)!;
		expect([status, failureReason]).to.deep.equal([
			PaymentStatus.FAILED,
			'HTLC timed out on chain'
		]);
	});

	describe('is refused, and nothing leaves', () => {
		const same = async (
			wanted: RegExp,
			...payment: Parameters<typeof ask>
		): Promise<void> => {
			const before = [adds(), ...has(0), ...has(1)];
			expect((await refused(...payment)).message).to.match(wanted);
			expect([adds(), ...has(0), ...has(1)]).to.deep.equal(before);
		};

		it('where either channel has too little, or may not carry it', async () => {
			// Side 1 has nothing in the final one yet, and 1% of it is never spent.
			const short = /^insufficient local balance on from channel$/;
			await same(short, 1, final, live.id, 1_000);
			await same(short, 0, final, live.id, 595_000);
			await same(
				/^insufficient inbound capacity on to channel$/,
				0,
				live.id,
				final,
				1_000
			);
			const manager = nodeOf(1).getChannelManager();
			const real = manager.finalUpdateLimits.bind(manager);
			manager.finalUpdateLimits = (id): ReturnType<typeof real> => {
				const limits = real(id)!;
				return {
					...limits,
					local: { ...limits.local, maxHtlcValueInFlightMsat: '5000000' }
				};
			};
			await same(
				/^amount exceeds our max_htlc_value_in_flight on the to channel$/,
				1,
				live.id,
				final,
				6_000
			);
		});

		it('where either of them has an asset in it', async () => {
			const manager = nodeOf(1).getChannelManager();
			const real = manager.finalOpeningInfo.bind(manager);
			manager.finalOpeningInfo = (id): ReturnType<typeof real> =>
				real(id).map((info) => ({
					...info,
					kind: 'asset',
					auxiliary: true,
					htlcUsable: false
				}));
			for (const [leg, from, to] of [
				['from', final, live.id],
				['to', live.id, final]
			])
				await same(
					new RegExp(
						`^An asset channel cannot be the ${leg} channel of a rebalance \\(`
					),
					1,
					from,
					to,
					1_000
				);
		});

		it('where either channel takes no payment now', async () => {
			const peer = nodeOf(0).getNodeId();
			nodeOf(1).getChannelManager().handlePeerDisconnected(peer);
			expect(nodeOf(1).getChannel(bytes(final))!.state).to.equal(
				ChannelState.AWAITING_REESTABLISH
			);
			await same(
				/^from channel not found or not usable: [0-9a-f]{64}$/,
				1,
				final,
				live.id,
				1_000
			);
			await same(
				/^to channel not found or not usable: [0-9a-f]{64}$/,
				0,
				live.id,
				'77'.repeat(32),
				1_000
			);
		});
	});
});

describe('A payment to oneself over two ordinary channels', function () {
	this.timeout(240_000);
	let s: Scratch;
	let live: IExistingNodes;
	/** The second of them, in which side 1 has nothing. */
	let second: string;
	beforeEach(async (): Promise<void> => {
		s = scratch('rebalance-ordinary-');
		live = await existingNodes(s);
		live.pay(0, 100_000);
		await live.pump();
		second = await live.openOrdinary();
	});
	afterEach((): void => {
		live.close();
		s.release();
	});

	const bytes = (id: string): Buffer => Buffer.from(id, 'hex');
	const own = (): LightningNode => live.nodes[1].node;
	const peer = (): LightningNode => live.nodes[0].node;
	const stateOf = (hash: Buffer): unknown[] => [
		own().getPayment(hash)!.status,
		own()['preimages'].has(hash.toString('hex')),
		own().getChannelManager()['_knownPreimages'].has(hash.toString('hex'))
	];
	/** The peer keeps what it gets, until the function that this gives is called. */
	const held = async (): Promise<{ hash: Buffer; letGo: () => void }> => {
		const to = peer();
		const take = to['handleIncomingHtlc'].bind(to);
		const kept: Parameters<typeof take>[] = [];
		to['handleIncomingHtlc'] = (...htlc): void => void kept.push(htlc);
		let hash!: Buffer;
		own()
			.rebalanceChannel({
				fromChannelId: bytes(live.id),
				toChannelId: bytes(second),
				amountSats: 10_000n,
				maxFeeSats: 100n,
				onPaymentHash: (told: Buffer): void => void (hash = told)
			})
			.catch((): void => undefined);
		await live.pump();
		return {
			hash,
			letGo: (): void => {
				to['handleIncomingHtlc'] = take;
				for (const htlc of kept) take(...htlc);
			}
		};
	};
	/** The peer sends another HTLC of the hash, to this side or through it. */
	const sends = (hash: Buffer, msat: bigint, back?: string): void => {
		const scid = back && own().getChannel(bytes(back))!.shortChannelId!;
		peer().sendPaymentToRoute(
			{
				hops: [
					{
						pubkey: bytes(own().getNodeId()),
						shortChannelId: Buffer.alloc(8, 1),
						amountToForwardMsat: msat + (scid ? 5_000n : 0n),
						outgoingCltvValue: scid ? 224 : 144
					},
					...(scid
						? [
								{
									pubkey: bytes(peer().getNodeId()),
									shortChannelId: bytes(scid),
									amountToForwardMsat: msat,
									outgoingCltvValue: 144
								}
						  ]
						: [])
				]
			},
			hash,
			144,
			Buffer.alloc(32, 5)
		);
	};
	const sentBy = (from: 0 | 1, first: number): number[] =>
		live.sent.slice(first).flatMap((m) => (m.from === from ? [m.type] : []));

	it('has its preimage apart until what comes in is taken', async () => {
		const { hash, letGo } = await held();
		expect(stateOf(hash)).to.deep.equal([PaymentStatus.PENDING, false, false]);
		letGo();
		await live.pump();
		expect(stateOf(hash)).to.deep.equal([PaymentStatus.COMPLETED, true, true]);
		const { itself } = own().getPayment(hash)!;
		expect(itself!.in).to.deep.equal({ channelId: second, msat: 10_000_000n });
	});

	it('takes nothing for another HTLC of its hash that goes on', async () => {
		const { hash } = await held();
		const first = live.sent.length;
		sends(hash, 2_000_000n, live.id);
		await live.pump();
		expect(sentBy(1, first)).to.include(MessageType.UPDATE_ADD_HTLC);
		await live.mine(2);
		expect(sentBy(1, first)).to.not.include(MessageType.UPDATE_FULFILL_HTLC);
		expect(stateOf(hash)).to.deep.equal([PaymentStatus.PENDING, false, false]);
	});

	it('takes nothing with it on the chain, after a start either', async () => {
		const { hash } = await held();
		live.restart(1);
		await live.meet();
		const first = live.sent.length;
		sends(hash, 4_000_000n);
		// This side gives it back, and the peer closes with a commitment that
		// still has it.
		await live.pump((): boolean =>
			sentBy(1, first).includes(MessageType.UPDATE_FAIL_HTLC)
		);
		const [channel] = [...peer()['htlcPaymentMap'].keys()][0].split(':');
		peer().forceCloseChannel(bytes(channel), bytes('0014' + '11'.repeat(20)));
		await live.mine(6);
		const all = [
			...live.chain.confirmed.values(),
			...live.chain.mempool.values()
		].map(({ tx }) => tx);
		expect(
			all.some((tx) => tx.outs.some(({ value }) => value === 4_000)),
			'the close has it'
		).to.equal(true);
		expect(
			all.flatMap((tx) =>
				tx.ins.flatMap(({ witness }) =>
					witness.filter((e) => e.length === 32 && sha256(e).equals(hash))
				)
			)
		).to.deep.equal([]);
		expect(stateOf(hash)).to.deep.equal([PaymentStatus.PENDING, false, false]);
	});
});
