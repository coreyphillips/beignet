/**
 * How many messages of a plain final channel can wait for their turn, or for
 * the depth of the funding. A peer sends many at once when it ends the parts
 * of one payment, and again after a reconnect. A message that is dropped
 * leaves the peer's next signature without its update, and the channel is
 * closed by force.
 */
import { expect } from 'chai';
import type { AddressInfo, Server } from 'net';
import { getPublicKey } from '../../src/lightning/crypto/ecdh';
import { MessageType } from '../../src/lightning/message/types';
import { PeerManager } from '../../src/lightning/transport/peer-manager';
import { scratch, type Scratch } from './helpers/channel-type-pairs';
import { conversionInit } from './helpers/conversion-managers';
import { settleLong } from './helpers/conversion-two-exits';
import {
	connectBeforeDepth,
	expectAgreed,
	offer,
	payBothWays,
	ratedPair,
	type IRatedPair
} from './helpers/final-rates';

const NONE = { opener: false, acceptor: false };
const PAYMENTS = 20;
/** What may wait at a side. */
const BOUND = 1024;

describe('Many messages of a plain final channel at once', function () {
	this.timeout(120_000);
	let s: Scratch;
	const ends: (() => void)[] = [];
	before((): void => {
		conversionInit();
	});
	beforeEach((): void => {
		s = scratch('final-message-bound-');
	});
	afterEach((): void => {
		for (const end of ends.splice(0)) end();
		s.release();
	});

	const pair = (): Promise<IRatedPair> => ratedPair(s, { rules: NONE });
	/** Side 1 offers the payments, all in one turn. */
	const offerAll = (p: IRatedPair): ReturnType<typeof offer>[] =>
		Array.from({ length: PAYMENTS }, () => {
			const offered = offer(p, 1);
			expect(offered.error).to.equal(undefined);
			return offered;
		});
	const until = async (done: () => boolean): Promise<void> => {
		for (let n = 0; n < 1000 && !done(); n++)
			await new Promise((next) => setTimeout(next, 20));
	};

	describe('in one read of a socket', () => {
		/**
		 * The two managers talk over two peer managers and one loopback
		 * connection from here on. Returns the most messages each side read
		 * in one turn.
		 */
		async function overTcp(p: IRatedPair): Promise<[number, number]> {
			const keys = [1, 2].map((byte): Buffer => Buffer.alloc(32, byte));
			const ids = keys.map((key): string => getPublicKey(key).toString('hex'));
			const peers = keys.map(
				(localPrivateKey): PeerManager => new PeerManager({ localPrivateKey })
			);
			const most: [number, number] = [0, 0];
			for (const i of [0, 1] as const) {
				const { peerManager } = p.managers[i] as unknown as {
					peerManager: Pick<PeerManager, 'sendToPeer'>;
				};
				peerManager.sendToPeer = (_peer, type, payload): void =>
					peers[i].sendToPeer(ids[1 - i], type, payload);
				let read = 0;
				peers[i].on('message', (_peer, type: number, payload: Buffer): void => {
					if (!read++)
						queueMicrotask((): void => {
							most[i] = Math.max(most[i], read);
							read = 0;
						});
					p.managers[i].handleMessage(p.nodeIds[1 - i], type, payload);
				});
			}
			ends.push((): void => peers.forEach((peer) => peer.destroy()));
			await peers[0].listen(0, '127.0.0.1');
			const { server } = peers[0] as unknown as { server: Server };
			const { port } = server.address() as AddressInfo;
			await peers[1].connectPeer(ids[0], '127.0.0.1', port);
			await until((): boolean => !!peers[0].getPeer(ids[1]));
			return most;
		}
		/** Both sides end up with `payments` open, and nothing is closed. */
		async function goesOn(p: IRatedPair, payments: number): Promise<void> {
			await until(
				(): boolean =>
					p.broadcasts.flat().length > 0 ||
					p.stores.every((store): boolean => {
						const { pending, htlcs } = store.loadFinalUpdateStatus(p.id)!;
						return !pending && htlcs.length === payments;
					})
			);
			expect(p.errors).to.deep.equal([[], []]);
			expectAgreed(p, 253, payments);
		}

		it(`takes ${PAYMENTS} payments`, async () => {
			const p = await pair();
			const most = await overTcp(p);
			offerAll(p);
			await goesOn(p, PAYMENTS);
			expect(most[0]).to.be.above(16);
		});

		it(`takes the ends of ${PAYMENTS} payments`, async () => {
			const p = await pair();
			const open = offerAll(p);
			await p.settle();
			expectAgreed(p, 253, PAYMENTS);
			const most = await overTcp(p);
			for (const { id, preimage } of open)
				expect(p.managers[0].fulfillHtlc(p.channelId, id, preimage)).to.include(
					{ ok: true }
				);
			await goesOn(p, 0);
			expect(most[1]).to.be.above(16);
		});
	});

	it(`takes ${PAYMENTS} payments that come again before a side that restarts knows the depth`, async () => {
		const p = await pair();
		// Without the opener's answer they all wait at the acceptor.
		p.link.hold((m): boolean => m.from === 0);
		offerAll(p);
		await p.settle();
		p.link.clearRules();
		p.crash(0, { reopen: true });
		await p.reconnect();
		await settleLong(p);
		expect(p.errors).to.deep.equal([[], []]);
		expectAgreed(p, 253, PAYMENTS);
	});

	describe('from a peer that sends without end', () => {
		/** The acceptor sends the opener `count` messages in one turn. */
		const flood = (p: IRatedPair, count: number): void => {
			const payload = Buffer.concat([p.channelId, Buffer.alloc(4)]);
			for (let n = 0; n < count; n++)
				p.managers[0].handleMessage(
					p.nodeIds[1],
					MessageType.UPDATE_FEE,
					payload
				);
		};
		/** The messages went with the connection, and the channel is as before. */
		async function isLeft(p: IRatedPair): Promise<void> {
			p.disconnect();
			await p.reconnect();
			await settleLong(p);
			expectAgreed(p, 253);
			await payBothWays(p);
		}

		it(`message ${BOUND + 1} in one turn is refused`, async () => {
			const p = await pair();
			flood(p, BOUND);
			expect(p.errors[0]).to.deep.equal([]);
			flood(p, 1);
			expect(p.errors[0]).to.have.length(1);
			expect(p.errors[0][0]).to.include('Too many pending opening messages');
			await isLeft(p);
		});

		it(`message ${BOUND + 1} before the depth is refused`, async () => {
			const p = await pair();
			await payBothWays(p);
			p.crash(0, { reopen: true });
			// The channel_reestablish is the first that waits.
			await connectBeforeDepth(p);
			flood(p, BOUND - 1);
			await p.settle();
			expect(p.errors[0]).to.deep.equal([]);
			flood(p, 1);
			await p.settle();
			expect(p.errors[0]).to.deep.equal([
				'Too many final commitment messages awaiting funding depth'
			]);
			await isLeft(p);
		});
	});
});
