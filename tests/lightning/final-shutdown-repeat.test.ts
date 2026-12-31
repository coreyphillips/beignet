/**
 * A `shutdown` of a plain final channel that comes again: on every new
 * connection of a close, and whenever the peer asks for the close once more.
 * It is the one on record, so it is answered from the store. The signer is
 * asked only when there is something left to make.
 */
import { expect } from 'chai';
import { getPublicKey } from '../../src/lightning/crypto/ecdh';
import { MessageType } from '../../src/lightning/message/types';
import {
	decodeShutdownMessage,
	encodeShutdownMessage
} from '../../src/lightning/message/channel-close';
import { scratch, type Scratch } from './helpers/channel-type-pairs';
import {
	NOTHING,
	rootOf,
	sentOf,
	shutdownAgain,
	signerOf
} from './helpers/close-messages';
import { conversionInit, PAIR_HEIGHT } from './helpers/conversion-managers';
import { settleLong } from './helpers/conversion-two-exits';
import {
	offer,
	payBothWays,
	ratedPair,
	type IRatedPair,
	type IRatedPairOptions
} from './helpers/final-rates';

const NONE = { opener: false, acceptor: false };
const SIDES = [0, 1] as const;

describe('A shutdown of a plain final channel that comes again', function () {
	this.timeout(60_000);
	let s: Scratch;
	before((): void => {
		conversionInit();
	});
	beforeEach((): void => {
		s = scratch('final-shutdown-repeat-');
	});
	afterEach((): void => s.release());

	const pair = (options: IRatedPairOptions = {}): Promise<IRatedPair> =>
		ratedPair(s, { rules: NONE, ...options });
	const start = (p: IRatedPair, i: 0 | 1 = 0): void => {
		expect(
			p.managers[i].initiateShutdown(p.channelId, p.closeScripts[i])
		).to.include({ ok: true });
	};
	const closeOf = (
		p: IRatedPair,
		i: 0 | 1
	): NonNullable<ReturnType<IRatedPair['stores'][0]['loadFinalSimpleClose']>> =>
		p.stores[i].loadFinalSimpleClose(p.id)!;
	const isClosed = (p: IRatedPair): boolean =>
		SIDES.every((i) => {
			const { localTransaction, peerTransaction } = closeOf(p, i);
			return !!localTransaction && !!peerTransaction;
		});

	for (const from of SIDES) {
		it(`while a payment is open, from side ${from}: the close goes on when it ends`, async () => {
			const p = await pair();
			const { id, preimage } = offer(p, 0);
			await p.settle();
			start(p, from);
			await settleLong(p);
			expect(await shutdownAgain(p, from)).to.deep.equal(NOTHING);
			expect(p.managers[1].fulfillHtlc(p.channelId, id, preimage)).to.include({
				ok: true
			});
			await settleLong(p);
			expect(isClosed(p)).to.equal(true);
		});

		it(`while the signatures of the close are on their way, from side ${from}`, async () => {
			const p = await pair();
			p.link.hold('CLOSING_COMPLETE');
			start(p, from);
			await settleLong(p);
			expect(await shutdownAgain(p, from)).to.deep.equal(NOTHING);
			p.link.clearRules();
			p.link.release();
			await settleLong(p);
			expect(isClosed(p)).to.equal(true);
		});

		it(`after the close, from side ${from}`, async () => {
			const p = await pair();
			await payBothWays(p);
			start(p, from);
			await settleLong(p);
			expect(isClosed(p)).to.equal(true);
			expect(await shutdownAgain(p, from)).to.deep.equal(NOTHING);
		});
	}

	it('while an update is under way: ours goes out when it ends', async () => {
		const p = await pair();
		p.link.hold((m) => m.from === 1);
		start(p, 1);
		// Offered before the opener has read the close.
		const { id, preimage, error } = offer(p, 0);
		expect(error).to.equal(undefined);
		await settleLong(p);
		p.link.release({ from: 1, name: 'SHUTDOWN' });
		p.link.clearRules();
		p.link.hold((m) => m.from === 1 && m.name !== 'SHUTDOWN');
		await settleLong(p);
		expect(p.stores[0].loadFinalUpdateStatus(p.id)!.pending).to.not.equal(null);
		expect(closeOf(p, 0).localShutdown).to.equal(undefined);
		expect(await shutdownAgain(p, 1)).to.deep.equal(NOTHING);
		p.link.clearRules();
		p.link.release();
		await settleLong(p);
		expect(closeOf(p, 0).localShutdown).to.be.a('string');
		p.managers[1].fulfillHtlc(p.channelId, id, preimage);
		await settleLong(p);
		expect(isClosed(p)).to.equal(true);
	});

	it('to a side that cannot pay the fee of its own signature', async () => {
		// The acceptor has less than the fee of a closing transaction.
		const p = await pair({ openerSats: 139_990 });
		start(p, 0);
		await settleLong(p);
		expect(closeOf(p, 1).localProposal).to.equal(undefined);
		expect(await shutdownAgain(p, 0)).to.deep.equal(NOTHING);
	});

	it('and finds something left to make: our own shutdown, then our signature', async () => {
		const p = await pair();
		const [store] = p.stores;
		const root = rootOf(p, 0);
		const status = store.loadFinalUpdateStatus.bind(store);
		const step = (
			view: Partial<NonNullable<ReturnType<typeof status>>>,
			feeratePerKw = 1000
		): number[] => {
			store.loadFinalUpdateStatus = (id): ReturnType<typeof status> => ({
				...status(id)!,
				...view
			});
			return store
				.finalSimpleCloseStep(p.id, root, {
					script: p.closeScripts[0],
					blockHeight: PAIR_HEIGHT,
					feeratePerKw,
					message: {
						type: MessageType.SHUTDOWN,
						payload: encodeShutdownMessage({
							channelId: p.channelId,
							scriptPubkey: p.closeScripts[1],
							shutdownNonce: Buffer.concat(
								[1, 2].map((byte) => getPublicKey(Buffer.alloc(32, byte)))
							)
						})
					}
				})
				.messages.map((m) => m.type);
		};
		const { SHUTDOWN, CLOSING_COMPLETE } = MessageType;
		expect(step({ pending: {} as never })).to.deep.equal([]);
		expect(step({}, 1_000_000)).to.deep.equal([SHUTDOWN]);
		expect(step({}, 1_000_000)).to.deep.equal([]);
		expect(step({})).to.deep.equal([CLOSING_COMPLETE]);
		expect(step({})).to.deep.equal([]);
	});

	it('but another one is refused as before', async () => {
		const p = await pair();
		p.link.hold('CLOSING_COMPLETE');
		start(p, 1);
		await settleLong(p);
		const { shutdownNonce } = decodeShutdownMessage(
			Buffer.from(closeOf(p, 0).peerShutdown!, 'hex')
		);
		p.managers[0].handleMessage(
			p.nodeIds[1],
			MessageType.SHUTDOWN,
			encodeShutdownMessage({
				channelId: p.channelId,
				scriptPubkey: p.closeScripts[0],
				shutdownNonce
			})
		);
		await settleLong(p);
		expect(p.errors[0].join()).to.include(
			'Peer changed an outstanding final shutdown'
		);
		expect(p.broadcasts.flat()).to.deep.equal([]);
	});

	it('on a new connection: what is stored goes out again, byte for byte, and the signer is not asked', async () => {
		const p = await pair();
		p.link.cutAt('CLOSING_COMPLETE');
		start(p, 0);
		await settleLong(p);
		expect(p.link.connected).to.equal(false);
		const stored = SIDES.map((i) => closeOf(p, i).localShutdown);
		const mark = p.link.sent.length;
		const shutdowns = SIDES.map((i) => {
			const asked: number[] = [];
			const step = p.stores[i].finalSimpleCloseStep.bind(p.stores[i]);
			const signer = signerOf(p, i);
			p.stores[i].finalSimpleCloseStep = (...args): ReturnType<typeof step> => {
				const before = signer.asked;
				const result = step(...args);
				if (args[2].message?.type === MessageType.SHUTDOWN)
					asked.push(signer.asked - before);
				return result;
			};
			return asked;
		});
		p.link.clearRules();
		await p.reconnect();
		await settleLong(p);
		expect(isClosed(p)).to.equal(true);
		expect(shutdowns).to.deep.equal([[0], [0]]);
		for (const i of SIDES)
			expect(
				p.link.sent
					.slice(mark)
					.filter((m) => m.from === i && m.name === 'SHUTDOWN')
					.map((m) => m.payload.toString('hex'))
			).to.deep.equal([stored[i]]);
		expect(sentOf(p, mark, 'CLOSING_COMPLETE').sort()).to.deep.equal([
			'0:CLOSING_COMPLETE',
			'1:CLOSING_COMPLETE'
		]);
	});
});
