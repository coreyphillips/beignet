/**
 * #2311: a remembered opening this side has not signed can be ended, by the
 * peer's tx_abort or by a local close, and then gives its wallet inputs
 * back to the device. One whose witness exists stands: its candidate can
 * still confirm.
 */
import { expect } from 'chai';
import fs from 'fs';
import os from 'os';
import path from 'path';
import sinon from 'sinon';
import { mnemonicToSeedSync } from 'bip39';
import { payments, Transaction } from 'bitcoinjs-lib';
import { nodeStorageView } from '../../src/cli/node-storage-view';
import {
	ChannelManager,
	type IChannelManagerConfig
} from '../../src/lightning/channel/channel-manager';
import {
	decodeTxAbortMessage,
	encodeTxAbortMessage
} from '../../src/lightning/message/interactive-tx';
import { Network } from '../../src/lightning/invoice/types';
import { bip32RootFromSeed } from '../../src/lightning/keys/wallet-keys';
import { LightningNode } from '../../src/lightning/node/lightning-node';
import type { IFundingProvider } from '../../src/lightning/node/types';
import { bindFinalDaemonView } from '../../src/lightning/storage/final-daemon-admission';
import { MessageType } from '../../src/lightning/message/types';
import { SqliteStorage } from '../../src/lightning/storage/sqlite-storage';
import {
	bindProbe,
	deviceOf,
	releaseSlots,
	TRANSCRIPT_CHANGED
} from './helpers/conversion-input-release';
import { TestChain, TestChainBackend } from './helpers/auxiliary-chain';
import { generateFinalGeneration } from './helpers/final-generation';
import { walletSigner, type Side } from './helpers/final-update-pair';
import { otherOpeningView } from './helpers/final-opening-commitment';
import {
	alice,
	bob,
	boundParticipant,
	signingFixture
} from './helpers/final-opening-signing';

const BOUND = 'throws: ' + TRANSCRIPT_CHANGED;
const refuses = (): never => {
	throw new Error('wallet is locked');
};

describe('An abandoned final opening releases its wallet inputs (#2311)', function () {
	this.timeout(60000);
	let dir: string, id: string, coin: string, commitment: Buffer;
	let a: SqliteStorage, b: SqliteStorage;
	const peer = bob.binding.nodeId;
	const reopen = (): void => {
		a.close();
		a = SqliteStorage.openFinalWallet(path.join(dir, 'a'), alice.binding);
	};
	const abortWire = (): Buffer =>
		encodeTxAbortMessage({
			channelId: Buffer.from(id, 'hex'),
			data: Buffer.from('out of funds')
		});
	const settle = (): Promise<void> =>
		new Promise((resolve) => setImmediate(resolve));

	/**
	 * An opening of `left` with bob that holds both commitments, and whose
	 * wallet then refused to sign: `store`'s input is bound to it.
	 */
	function bound(
		store: SqliteStorage,
		left: Side
	): { id: string; coin: string; commitment: Buffer } {
		const f = signingFixture(false, left, bob);
		// Inputs each side's key can sign.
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
		const share = store.signFinalPeerCommitment(
			f.id,
			f.terms,
			left.root,
			left.index
		);
		store.acceptFinalPeerCommitment(
			f.id,
			f.terms,
			left.root,
			left.index,
			b.signFinalPeerCommitment(f.id, other.terms, bob.root, bob.index)
		);
		expect(() => store.finalOpeningTxSignatures(f.id, refuses)).to.throw(
			'wallet is locked'
		);
		const input = f.funding.ins[0];
		const outpoint =
			Buffer.from(input.hash).reverse().toString('hex') + ':' + input.index;
		expect(bindProbe(store, outpoint)).to.equal(BOUND);
		return { id: f.id, coin: outpoint, commitment: share };
	}

	beforeEach(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opening-input-release-'));
		a = SqliteStorage.createFinalWallet(path.join(dir, 'a'), alice.binding);
		b = SqliteStorage.createFinalWallet(path.join(dir, 'b'), bob.binding);
		({ id, coin, commitment } = bound(a, alice));
	});
	afterEach(() => {
		sinon.restore();
		a.close();
		b.close();
		fs.rmSync(dir, { recursive: true, force: true });
	});

	const sign = (): Buffer =>
		a.finalOpeningTxSignatures(
			id,
			walletSigner(alice.keys.fundingPrivkey, 0, [])
		);

	it('frees the input, never signs again, and is no longer listed, also after a restart', () => {
		expect(a.abandonFinalOpening(id)).to.equal(true);
		expect(releaseSlots(a)).to.deep.equal(['wallet-release/opening/' + id]);
		for (const restarted of [false, true]) {
			if (restarted) reopen();
			expect(a.finalOpeningAbandoned(id)).to.equal(true);
			expect(a.loadFinalOpenings()).to.deep.equal([]);
			expect(a.loadFinalDaemonOpenings()).to.deep.equal([]);
			expect(() => a.finalOpeningTxSignatures(id, refuses)).to.throw(
				'Funding attempt has ended'
			);
		}
		expect(bindProbe(a, coin)).to.equal('binds');
	});

	it('stands once the witness is on the device, even if the wallet never saved it', () => {
		const device = deviceOf(a);
		const finish = device.finish.bind(device);
		// The device commits the witness, then the wallet's own commit is lost.
		sinon
			.stub(device, 'finish')
			.callsFake((slot: string, transcript: string, result: Buffer): never => {
				finish(slot, transcript, result);
				throw new Error('cut off');
			});
		expect(sign).to.throw('cut off');
		sinon.restore();
		expect(a.loadFinalLocalTxSignatures(id)).to.equal(null);
		expect(a.abandonFinalOpening(id)).to.equal(false);
		expect(a.finalOpeningAbandoned(id)).to.equal(false);
		expect(bindProbe(a, coin)).to.equal(BOUND);
		expect(sign()).to.be.instanceOf(Buffer);
	});

	/** A manager, by default on alice's store, with what it sends, reports, ends and unpledges. */
	function connect(
		store = a,
		side = alice,
		verifyRemoteFundingInput: IChannelManagerConfig['verifyRemoteFundingInput'] = async () =>
			'unspent'
	): {
		manager: ChannelManager;
		sent: { type: MessageType; payload: Buffer }[];
		errors: string[];
		ended: string[];
		unpledged: { txid: string; vout: number }[];
	} {
		const manager = new ChannelManager({
			finalOpening: { storage: store, root: side.root },
			verifyRemoteFundingInput,
			persistence: { persist: () => 'committed' }
		} as unknown as IChannelManagerConfig);
		const seen = {
			manager,
			sent: [] as { type: MessageType; payload: Buffer }[],
			errors: [] as string[],
			ended: [] as string[],
			unpledged: [] as { txid: string; vout: number }[]
		};
		manager.setFundingProvider({
			resolveFinalOpeningInputs: async () =>
				walletSigner(side.keys.fundingPrivkey, side === alice ? 0 : 1, []),
			releaseInputPledges: async (
				outpoints: { txid: string; vout: number }[]
			) => {
				seen.unpledged.push(...outpoints);
			}
		} as unknown as IFundingProvider);
		manager.on('message:outbound', (_peer, type, payload) =>
			seen.sent.push({ type, payload })
		);
		manager.on('error', (_id, reason) => seen.errors.push(reason));
		manager.on('opening:abandoned', (channelId, reason) =>
			seen.ended.push(channelId.toString('hex') + ': ' + reason)
		);
		return seen;
	}
	const pledge = (): { txid: string; vout: number } => ({
		txid: coin.split(':')[0],
		vout: 0
	});

	it("ends at the peer's tx_abort with an echo, and answers a later reconnect with another", async () => {
		const now = connect();
		now.manager.handleMessage(peer, MessageType.TX_ABORT, abortWire());
		await settle();
		expect(now.errors).to.deep.equal([]);
		expect(now.sent.map((m) => m.type)).to.deep.equal([MessageType.TX_ABORT]);
		expect(
			decodeTxAbortMessage(now.sent[0].payload).channelId.toString('hex')
		).to.equal(id);
		expect(now.ended).to.deep.equal([
			id + ': Peer aborted the opening: out of funds'
		]);
		expect(now.unpledged).to.deep.equal([pledge()]);
		expect(now.manager.countChannelsWithPeer(peer)).to.equal(0);
		expect(bindProbe(a, coin)).to.equal('binds');

		reopen();
		const later = connect();
		expect(later.manager.countChannelsWithPeer(peer)).to.equal(0);
		// The peer's echo asks for nothing.
		later.manager.handleMessage(peer, MessageType.TX_ABORT, abortWire());
		await settle();
		expect(later.sent).to.deep.equal([]);
		later.manager.handleMessage(
			peer,
			MessageType.CHANNEL_REESTABLISH,
			Buffer.from(id, 'hex')
		);
		await settle();
		expect(later.sent.map((m) => m.type)).to.deep.equal([MessageType.TX_ABORT]);
		expect(later.errors).to.deep.equal([]);
		expect(later.ended).to.deep.equal([]);
	});

	for (const aborts of [true, false])
		it(
			aborts
				? "ends at the peer's tx_abort while its inputs are verified, unsigned"
				: 'signs once its inputs are verified, with no tx_abort',
			async () => {
				// Bob adds less, so he signs once alice's commitment is in.
				let verified = (): void => undefined;
				const paused = new Promise<void>((resolve) => (verified = resolve));
				const now = connect(b, bob, async () => {
					await paused;
					return 'unspent';
				});
				const from = alice.binding.nodeId;
				now.manager.handleMessage(
					from,
					MessageType.COMMITMENT_SIGNED,
					commitment
				);
				await settle();
				expect(now.sent).to.deep.equal([]);
				if (aborts)
					now.manager.handleMessage(from, MessageType.TX_ABORT, abortWire());
				verified();
				for (let i = 0; i < 10; i++) await settle();
				expect(now.errors).to.deep.equal([]);
				expect(now.sent.map((m) => m.type)).to.deep.equal([
					aborts ? MessageType.TX_ABORT : MessageType.TX_SIGNATURES
				]);
				expect(now.ended).to.have.length(aborts ? 1 : 0);
				expect(b.finalOpeningAbandoned(id)).to.equal(aborts);
			}
		);

	it('frees the pledges and tells the host even if the abort cannot be sent', () => {
		const { manager, ended, unpledged } = connect();
		manager.handlePeerReconnected(peer);
		manager.on('message:outbound', () => {
			throw new Error('socket is gone');
		});
		expect(
			manager.forceClose(Buffer.from(id, 'hex'), Buffer.alloc(0)).ok
		).to.equal(true);
		expect(ended).to.have.length(1);
		expect(unpledged).to.deep.equal([pledge()]);
	});

	it('stands at a tx_abort once our witness has left', async () => {
		sign();
		const now = connect();
		now.manager.handleMessage(peer, MessageType.TX_ABORT, abortWire());
		await settle();
		expect(now.ended).to.deep.equal([]);
		expect(now.sent).to.deep.equal([]);
		expect(now.unpledged).to.deep.equal([]);
		expect(now.manager.countChannelsWithPeer(peer)).to.equal(1);
		expect(a.finalOpeningAbandoned(id)).to.equal(false);
		expect(bindProbe(a, coin)).to.equal(BOUND);
	});

	it('is dropped by a force close, with nothing to broadcast', () => {
		const { manager, ended, unpledged } = connect();
		const channel = Buffer.from(id, 'hex');
		expect(manager.finalOpeningInfo(channel)).to.have.length(1);
		expect(manager.forceClose(channel, Buffer.alloc(0))).to.deep.equal({
			ok: true,
			actions: []
		});
		expect(ended).to.deep.equal([id + ': Opening closed locally']);
		expect(unpledged).to.deep.equal([pledge()]);
		expect(manager.finalOpeningInfo(channel)).to.deep.equal([]);
		expect(manager.finalOpeningInfo()).to.deep.equal([]);
		expect(bindProbe(a, coin)).to.equal('binds');
		expect(manager.forceClose(channel, Buffer.alloc(0)).ok).to.equal(false);
	});

	it('is voided on the node, which stops listing it', async () => {
		const fresh = generateFinalGeneration(1);
		const seed = mnemonicToSeedSync(fresh.mnemonic);
		const side = boundParticipant(bip32RootFromSeed(seed), 1, fresh.binding);
		const store = SqliteStorage.createFinalWallet(
			path.join(dir, 'node'),
			fresh.binding
		);
		b.close();
		b = SqliteStorage.createFinalWallet(path.join(dir, 'b2'), bob.binding);
		const opening = bound(store, side);
		const storage = nodeStorageView(store);
		const chainBackend = Object.assign(new TestChainBackend(new TestChain()), {
			listUnspent: async (): Promise<never[]> => []
		});
		const fundingProvider = {
			resolveFinalOpeningInputs: async () => []
		} as unknown as IFundingProvider;
		bindFinalDaemonView(storage, side.root, fundingProvider, chainBackend);
		const node = LightningNode.fromMnemonic(fresh.mnemonic, {
			network: Network.REGTEST,
			seed,
			storage,
			chainBackend,
			fundingProvider,
			peerStorageEnabled: false
		});
		try {
			const voided: string[] = [],
				errors: string[] = [];
			node.on('channel:voided', (e) =>
				voided.push(e.channelId.toString('hex'))
			);
			node.on('node:error', (e) => errors.push(e.code + ': ' + e.message));
			const channel = Buffer.from(opening.id, 'hex');
			expect(node.listChannels()).to.have.length(1);
			const { channelManager, chainWatcher } = node as unknown as {
				channelManager: ChannelManager;
				chainWatcher: { watchedFundings: Map<string, unknown> };
			};
			const watches = chainWatcher.watchedFundings;
			channelManager.restoreFinalOpeningBroadcasts();
			await settle();
			expect([...watches.keys()]).to.deep.equal([opening.id]);
			expect(node.forceCloseChannel(channel, Buffer.alloc(22))).to.deep.equal({
				ok: true,
				commitmentTxid: undefined
			});
			expect(voided).to.deep.equal([opening.id]);
			expect(errors).to.deep.equal([]);
			expect([...watches.keys()]).to.deep.equal([]);
			expect(node.listChannels()).to.deep.equal([]);
			expect(node.getChannel(channel)).to.equal(undefined);
			expect(bindProbe(store, opening.coin)).to.equal('binds');
		} finally {
			node.destroy();
			store.close();
		}
	});

	it('is refused to a side that adds no input, whose peer could confirm it alone', () => {
		const store = SqliteStorage.createFinalWallet(
			path.join(dir, 'c'),
			bob.binding
		);
		try {
			const f = signingFixture(true);
			const { candidate, terms } = f.counterpart;
			expect(candidate.inputs.some((i) => i.isLocal)).to.equal(false);
			store.allocateFinalChannelKeyIndex(bob.index);
			store.rememberFinalOpeningSession(
				candidate,
				alice.binding.nodeId,
				terms,
				bob.index
			);
			expect(store.abandonFinalOpening(f.id)).to.equal(false);
			expect(store.loadFinalOpenings()).to.have.length(1);
		} finally {
			store.close();
		}
	});
});
