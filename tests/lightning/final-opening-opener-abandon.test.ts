/**
 * Opener-only abandon on channel_reestablish ERROR reply:
 * When only the opener persisted an unsigned final opening (with local funding
 * inputs and no local tx_signatures yet) and the peer answers channel_reestablish
 * with an ERROR (unknown channel), the opener abandons the opening and frees its
 * bound wallet coins. A signed opening and a 0-input acceptor are NOT abandoned.
 */
import { expect } from 'chai';
import fs from 'fs';
import os from 'os';
import path from 'path';
import sinon from 'sinon';
import { payments, Transaction } from 'bitcoinjs-lib';
import {
	ChannelManager,
	type IChannelManagerConfig
} from '../../src/lightning/channel/channel-manager';
import { FinalOpeningTransport } from '../../src/lightning/channel/final-opening-transport';
import { OUTSIDE_STORED_OPENING } from '../../src/lightning/channel/asset-splice-update-transport';
import { encodeErrorMessage } from '../../src/lightning/message/error';
import { MessageType } from '../../src/lightning/message/types';
import type { IFundingProvider } from '../../src/lightning/node/types';
import { SqliteStorage } from '../../src/lightning/storage/sqlite-storage';
import {
	bindProbe,
	releaseSlots,
	TRANSCRIPT_CHANGED
} from './helpers/conversion-input-release';
import { otherOpeningView } from './helpers/final-opening-commitment';
import { alice, bob, signingFixture } from './helpers/final-opening-signing';
import { walletSigner, type Side } from './helpers/final-update-pair';

const BOUND = 'throws: ' + TRANSCRIPT_CHANGED;
const refuses = (): never => {
	throw new Error('wallet is locked');
};
const settle = (): Promise<void> =>
	new Promise((resolve) => setImmediate(resolve));

describe('Opener-only final opening abandon on peer reestablish error', function () {
	this.timeout(60_000);
	let dir: string;
	let a: SqliteStorage;
	let b: SqliteStorage;
	const peer = bob.binding.nodeId;

	beforeEach(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opener-abandon-'));
		a = SqliteStorage.createFinalWallet(path.join(dir, 'a.db'), alice.binding);
		b = SqliteStorage.createFinalWallet(path.join(dir, 'b.db'), bob.binding);
	});

	afterEach(() => {
		sinon.restore();
		a.close();
		b.close();
		fs.rmSync(dir, { recursive: true, force: true });
	});

	function createUnsignedOpening(
		store: SqliteStorage,
		left: Side,
		{ zeroLocalInputs = false } = {}
	): { id: string; coin: string; tx: Transaction } {
		if (zeroLocalInputs) {
			// Single-funded by bob -> left (alice) is a valid 0-input acceptor.
			const f = signingFixture(true, bob, left);
			const prev = Transaction.fromHex(f.candidate.inputs[0].prevTxHex);
			prev.outs[0].script = payments.p2wpkh({
				pubkey: bob.keys.channelBasepoints.fundingPubkey
			}).output!;
			f.candidate.inputs[0].prevTxHex = prev.toHex();
			f.funding.ins[0].hash = prev.getHash();
			f.candidate.fundingTxHex = f.funding.toHex();
			const acceptorView = otherOpeningView(f.candidate, f.terms);
			const bobStore = SqliteStorage.createFinalWallet(
				path.join(dir, 'bob-zero.db'),
				bob.binding
			);
			try {
				store.allocateFinalChannelKeyIndex(left.index);
				bobStore.allocateFinalChannelKeyIndex(bob.index);
				store.rememberFinalOpeningSession(
					acceptorView.candidate,
					peer,
					acceptorView.terms,
					left.index
				);
				bobStore.rememberFinalOpeningSession(
					f.candidate,
					left.binding.nodeId,
					f.terms,
					bob.index
				);
				const nonces = [
					store.finalOpeningTxComplete(f.id, left.keys.fundingPrivkey),
					bobStore.finalOpeningTxComplete(f.id, bob.keys.fundingPrivkey)
				];
				store.rememberFinalPeerTxComplete(f.id, nonces[1]);
				bobStore.rememberFinalPeerTxComplete(f.id, nonces[0]);
				store.acceptFinalPeerCommitment(
					f.id,
					acceptorView.terms,
					left.root,
					left.index,
					bobStore.signFinalPeerCommitment(f.id, f.terms, bob.root, bob.index)
				);
			} finally {
				bobStore.close();
			}
			const input = f.funding.ins[0];
			const coin =
				Buffer.from(input.hash).reverse().toString('hex') + ':' + input.index;
			return { id: f.id, coin, tx: f.funding };
		}
		const f = signingFixture(false, left, bob);
		for (const [i, side] of [left, bob].entries()) {
			const prev = Transaction.fromHex(f.candidate.inputs[i].prevTxHex);
			prev.outs[0].script = payments.p2wpkh({
				pubkey: side.keys.channelBasepoints.fundingPubkey
			}).output!;
			f.candidate.inputs[i].prevTxHex = prev.toHex();
			f.funding.ins[i].hash = prev.getHash();
		}
		f.candidate.fundingTxHex = f.funding.toHex();
		const other = otherOpeningView(f.candidate, f.terms);
		store.allocateFinalChannelKeyIndex(left.index);
		b.allocateFinalChannelKeyIndex(bob.index);
		store.rememberFinalOpeningSession(f.candidate, peer, f.terms, left.index);
		b.rememberFinalOpeningSession(
			other.candidate,
			left.binding.nodeId,
			other.terms,
			bob.index
		);
		const nonces = [
			store.finalOpeningTxComplete(f.id, left.keys.fundingPrivkey),
			b.finalOpeningTxComplete(f.id, bob.keys.fundingPrivkey)
		];
		store.rememberFinalPeerTxComplete(f.id, nonces[1]);
		b.rememberFinalPeerTxComplete(f.id, nonces[0]);
		store.signFinalPeerCommitment(f.id, f.terms, left.root, left.index);
		store.acceptFinalPeerCommitment(
			f.id,
			f.terms,
			left.root,
			left.index,
			b.signFinalPeerCommitment(f.id, other.terms, bob.root, bob.index)
		);
		const input = f.funding.ins[0];
		const coin =
			Buffer.from(input.hash).reverse().toString('hex') + ':' + input.index;
		expect(() => store.finalOpeningTxSignatures(f.id, refuses)).to.throw(
			'wallet is locked'
		);
		expect(bindProbe(store, coin)).to.equal(BOUND);
		return { id: f.id, coin, tx: f.funding };
	}

	function makeManager(
		store: SqliteStorage,
		side: Side
	): {
		manager: ChannelManager;
		sent: { peer: string; type: MessageType; payload: Buffer }[];
		errors: string[];
		ended: string[];
		unpledged: { txid: string; vout: number }[];
	} {
		const manager = new ChannelManager({
			finalOpening: { storage: store, root: side.root },
			verifyRemoteFundingInput: async () => 'unspent',
			persistence: { persist: () => 'committed' }
		} as unknown as IChannelManagerConfig);
		const sent: { peer: string; type: MessageType; payload: Buffer }[] = [];
		const errors: string[] = [];
		const ended: string[] = [];
		const unpledged: { txid: string; vout: number }[] = [];
		manager.setFundingProvider({
			resolveFinalOpeningInputs: async () =>
				walletSigner(side.keys.fundingPrivkey, side === alice ? 0 : 1, []),
			releaseInputPledges: async (
				outpoints: { txid: string; vout: number }[]
			) => {
				unpledged.push(...outpoints);
			}
		} as unknown as IFundingProvider);
		manager.on('message:outbound', (p, type, payload) =>
			sent.push({ peer: p, type, payload })
		);
		manager.on('error', (_id, reason) => errors.push(reason));
		manager.on('opening:abandoned', (channelId, reason) =>
			ended.push(channelId.toString('hex') + ': ' + reason)
		);
		return { manager, sent, errors, ended, unpledged };
	}

	it('abandons an unsigned opener-only opening when peer replies with ERROR to channel_reestablish and frees its coins', async () => {
		const { id, coin } = createUnsignedOpening(a, alice);
		// Bob does NOT know this opening (simulate a fresh bob store that never persisted it).
		const freshBob = SqliteStorage.createFinalWallet(
			path.join(dir, 'bob-fresh.db'),
			bob.binding
		);
		try {
			const opener = makeManager(a, alice);
			const peerMgr = makeManager(freshBob, bob);

			// Opener reconnects and sends channel_reestablish (which includes finalTaproot TLVs!).
			opener.manager.handlePeerReconnected(peer);
			await settle();
			const reestablish = opener.sent.find(
				(m) => m.type === MessageType.CHANNEL_REESTABLISH
			);
			expect(reestablish, 'opener sent channel_reestablish').to.not.equal(
				undefined
			);

			// Peer does not know the channel -> must decode cleanly and reply with ERROR.
			peerMgr.manager.handleMessage(
				alice.binding.nodeId,
				MessageType.CHANNEL_REESTABLISH,
				reestablish!.payload
			);
			await settle();
			const errReply = peerMgr.sent.find((m) => m.type === MessageType.ERROR);
			expect(errReply, 'peer replied with ERROR').to.not.equal(undefined);

			// Deliver peer's ERROR back to opener -> abandons opening and frees coins!
			opener.manager.handleMessage(peer, MessageType.ERROR, errReply!.payload);
			await settle();

			expect(opener.errors).to.deep.equal([]);
			expect(opener.ended).to.have.length(1);
			expect(opener.ended[0]).to.contain(id);
			expect(opener.unpledged).to.deep.equal([
				{ txid: coin.split(':')[0], vout: 0 }
			]);
			expect(a.finalOpeningAbandoned(id)).to.equal(true);
			expect(releaseSlots(a)).to.deep.equal(['wallet-release/opening/' + id]);
			expect(bindProbe(a, coin)).to.equal('binds');
			expect(opener.manager.finalOpeningInfo()).to.deep.equal([]);
		} finally {
			freshBob.close();
		}
	});

	it('does NOT abandon a signed opening or a 0-input opening on peer ERROR', async () => {
		// The transport also refuses a signed opening. Check that a peer
		// error never even enters the release path for one.
		const abandon = sinon.spy(FinalOpeningTransport.prototype, 'abandon');
		const { id, coin } = createUnsignedOpening(a, alice);
		a.finalOpeningTxSignatures(
			id,
			walletSigner(alice.keys.fundingPrivkey, 0, [])
		);
		const opener = makeManager(a, alice);
		opener.manager.handlePeerReconnected(peer);
		await settle();
		const errPayload = encodeErrorMessage({
			channelId: Buffer.from(id, 'hex'),
			data: Buffer.from('unknown or closed channel')
		});
		opener.manager.handleMessage(peer, MessageType.ERROR, errPayload);
		await settle();

		expect(abandon.called).to.equal(false);
		expect(a.finalOpeningAbandoned(id)).to.equal(false);
		expect(opener.ended).to.deep.equal([]);
		expect(opener.unpledged).to.deep.equal([]);
		expect(opener.errors).to.include(OUTSIDE_STORED_OPENING);
		expect(bindProbe(a, coin)).to.equal(BOUND);

		// 2. 0-input acceptor opening MUST NOT be abandoned on peer ERROR.
		const zeroStore = SqliteStorage.createFinalWallet(
			path.join(dir, 'zero.db'),
			alice.binding
		);
		try {
			const zero = createUnsignedOpening(zeroStore, alice, {
				zeroLocalInputs: true
			});
			const acceptor = makeManager(zeroStore, alice);
			acceptor.manager.handlePeerReconnected(peer);
			await settle();
			acceptor.manager.handleMessage(
				peer,
				MessageType.ERROR,
				encodeErrorMessage({
					channelId: Buffer.from(zero.id, 'hex'),
					data: Buffer.from('unknown or closed channel')
				})
			);
			await settle();
			expect(abandon.called).to.equal(false);
			expect(zeroStore.finalOpeningAbandoned(zero.id)).to.equal(false);
			expect(acceptor.ended).to.deep.equal([]);
			expect(acceptor.errors).to.include(OUTSIDE_STORED_OPENING);
		} finally {
			zeroStore.close();
		}
	});

	it('ignores ERROR from a stranger peer or with a malformed payload', async () => {
		const { id, coin } = createUnsignedOpening(a, alice);
		const opener = makeManager(a, alice);
		opener.manager.handlePeerReconnected(peer);
		await settle();

		const stranger = '02' + 'ab'.repeat(32);
		const validErr = encodeErrorMessage({
			channelId: Buffer.from(id, 'hex'),
			data: Buffer.from('unknown or closed channel')
		});
		opener.manager.handleMessage(stranger, MessageType.ERROR, validErr);
		await settle();
		expect(a.finalOpeningAbandoned(id)).to.equal(false);

		// Malformed ERROR (truncated length prefix) from the real peer must not abandon.
		opener.manager.handleMessage(
			peer,
			MessageType.ERROR,
			Buffer.concat([Buffer.from(id, 'hex'), Buffer.from([0x00, 0x10])])
		);
		await settle();
		expect(a.finalOpeningAbandoned(id)).to.equal(false);
		expect(bindProbe(a, coin)).to.equal(BOUND);
	});
});
