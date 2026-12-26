import { expect } from 'chai';
import { LightningNode } from '../../src/lightning/node/lightning-node';
import type { IChannelInfo } from '../../src/lightning/node/types';
import type { SqliteStorage } from '../../src/lightning/storage/sqlite-storage';
import {
	ChannelManager,
	type IChannelManagerConfig
} from '../../src/lightning/channel/channel-manager';
import { encodeChannelReadyMessage } from '../../src/lightning/message/channel-funding';
import {
	decodeChannelReestablishMessage,
	encodeChannelReestablishMessage
} from '../../src/lightning/message/channel-reestablish';
import { MessageType } from '../../src/lightning/message/types';
import { alice, bob, signingFixture } from './helpers/final-opening-signing';
import { FinalUpdateDataLossError } from '../../src/lightning/storage/final-channel-updates';
import type { TxidHex } from '../../src/utils/identifiers';

interface IReadyFixture {
	channelId: Buffer;
	peer: string;
	displayTxid: TxidHex;
	manager: ChannelManager;
	localReady: Buffer;
	remoteReady: Buffer;
	sent: Array<{ type: MessageType; payload: Buffer }>;
	nonce: Buffer;
	reestablish(txid?: Buffer): Buffer;
	receive(type: MessageType, bytes: Buffer, sender?: string): Promise<void>;
	peerNonce(): Buffer | undefined;
	remote(): Buffer | null;
	info(): IChannelInfo;
}

function setup(): IReadyFixture {
	const { id, candidate, terms, funding } = signingFixture(true);
	const channelId = Buffer.from(id, 'hex');
	const peer = bob.binding.nodeId;
	const signed = funding.toBuffer();
	const fundingTxid = funding.getHash();
	const displayTxid = funding.getId() as TxidHex;
	const point = bob.keys.channelBasepoints.fundingPubkey;
	const nonce = Buffer.concat([point, point]);
	const remoteReady = encodeChannelReadyMessage({
		channelId,
		secondPerCommitmentPoint: point,
		nextLocalNonce: nonce
	});
	const localReady = encodeChannelReadyMessage({
		channelId,
		secondPerCommitmentPoint: alice.keys.channelBasepoints.fundingPubkey,
		nextLocalNonce: nonce
	});
	const session = { peer, terms, channelKeyIndex: alice.index };
	let local: Buffer | null = null;
	let remote: Buffer | null = null;
	let generation = 0;
	let peerNonce: Buffer | undefined;
	let closing = false;
	const opening = (): NonNullable<
		ReturnType<SqliteStorage['loadFinalDaemonOpening']>
	> => ({
		candidate,
		session,
		funding: signed,
		...(local && remote && { readyExchanged: true }),
		...(closing && { exitToBroadcast: signed })
	});
	const store: Partial<SqliteStorage> = {
		loadFinalDaemonOpening: (key) => (key === id ? opening() : null),
		loadFinalDaemonOpenings: () => [opening()],
		loadFinalOpeningIds: () => [id],
		finalOpeningExitRequested: () => closing,
		loadFinalOpenings: () => [candidate],
		loadFinalOpeningSession: (key) => (key === id ? session : null),
		loadFinalOpening: (key) => (key === id ? candidate : null),
		loadFinalSpliceAttempts: () => [],
		loadFinalLocalTxComplete: () => null,
		loadFinalPeerTxComplete: () => null,
		loadFinalSimpleClose: () => null,
		loadFinalOpeningExit: () => signed,
		loadFinalPeerTxSignatures: () => signed,
		loadFinalLocalTxSignatures: () => signed,
		loadFinalPeerCommitment: () => signed,
		loadFinalFundingTransaction: () => signed,
		renewFinalReestablishNonce: () =>
			Buffer.concat([
				point,
				++generation % 2 ? point : alice.keys.channelBasepoints.fundingPubkey
			]),
		rememberFinalPeerReestablishNonce: (_id, value) => {
			peerNonce = value;
		},
		finalOpeningChannelReady: () => (local = localReady),
		loadFinalLocalChannelReady: () => local,
		loadFinalPeerChannelReady: () => remote,
		rememberFinalPeerChannelReady: (_id, payload) => {
			remote = payload;
		},
		requestFinalOpeningExit: () => {
			closing = true;
			return signed;
		}
	};
	const manager = new ChannelManager({
		finalOpening: {
			storage: store as SqliteStorage,
			root: alice.root
		},
		verifyRemoteFundingInput: async () => 'unspent',
		persistence: { persist: () => 'committed' }
	} as unknown as IChannelManagerConfig);
	const sent: IReadyFixture['sent'] = [];
	manager.on('message:outbound', (_peer, type, payload) =>
		sent.push({ type, payload })
	);
	// These tests exercise refusal paths through the public dispatcher.
	manager.on('error', () => {});
	const reestablish: IReadyFixture['reestablish'] = (txid = fundingTxid) =>
		encodeChannelReestablishMessage({
			channelId,
			nextCommitmentNumber: 1n,
			nextRevocationNumber: 0n,
			yourLastPerCommitmentSecret: Buffer.alloc(32),
			myCurrentPerCommitmentPoint: Buffer.from(
				terms.remoteBasepoints.firstPerCommitmentPoint,
				'hex'
			),
			nextLocalNonces: [{ fundingTxid: txid, nonce }]
		});
	const receive: IReadyFixture['receive'] = async (
		type,
		bytes,
		sender = peer
	) => {
		manager.handleMessage(sender, type, bytes);
		await new Promise<void>((done) => setImmediate(done));
	};
	return {
		channelId,
		peer,
		displayTxid,
		manager,
		localReady,
		remoteReady,
		sent,
		nonce,
		reestablish,
		receive,
		peerNonce: (): Buffer | undefined => peerNonce,
		remote: (): Buffer | null => remote,
		info: (): IChannelInfo => manager.finalOpeningInfo(channelId)[0]
	};
}

describe('Final channel readiness on the daemon dispatcher', () => {
	const listed = (): {
		f: IReadyFixture;
		store: SqliteStorage;
		first: string;
		second: string;
	} => {
		const f = setup();
		const store = f.manager['config'].finalOpening!.storage;
		const first = f.channelId.toString('hex');
		const second = 'ac'.repeat(32);
		const opening = store.loadFinalDaemonOpening(first)!;
		store.loadFinalOpeningIds = (): string[] => [first, second];
		store.loadFinalDaemonOpening = (id): typeof opening => ({
			...opening,
			candidate: { ...opening.candidate, channelId: id }
		});
		return { f, store, first, second };
	};
	it('reports only the proven stale channel as errored', () => {
		const { f, first } = listed();
		f.manager.finalUpdateStatus = (id): null => {
			if (id === first) throw new FinalUpdateDataLossError();
			return null;
		};
		const rows = f.manager.finalOpeningInfo();
		expect(rows.map((r) => r.state)).to.deep.equal([
			'ERRORED',
			'AWAITING_FUNDING_CONFIRMED'
		]);
		expect(rows[0].htlcUsable).to.equal(false);
		expect(rows[0].spendableOutboundMsat).to.equal(0n);
		expect(rows[0].localBalanceMsat).to.equal(0n);
		expect(rows[0].remoteBalanceMsat).to.equal(0n);
	});
	for (const [what, fail] of [
		[
			'opening',
			(store, id, read): void => {
				const load = store.loadFinalDaemonOpening;
				store.loadFinalDaemonOpening = (x): ReturnType<typeof load> => {
					if (x === id) read();
					return load(x);
				};
			}
		],
		[
			'status',
			(_store, id, read, manager): void => {
				manager.finalUpdateStatus = (x): null => {
					if (x === id) read();
					return null;
				};
			}
		]
	] as [
		string,
		(
			store: SqliteStorage,
			id: string,
			read: () => void,
			manager: ChannelManager
		) => void
	][])
		it(`leaves a channel whose ${what} cannot be read out of the listing and names it once per fault (#2337)`, () => {
			const { f, store, first, second } = listed();
			let fault: string | undefined = 'Journal read failed';
			fail(
				store,
				first,
				() => {
					if (fault) throw new Error(fault);
				},
				f.manager
			);
			const reports: string[] = [];
			const relisted: string[][] = [];
			const ids = (): string[] =>
				f.manager.finalOpeningInfo().map((r) => r.channelId.toString('hex'));
			f.manager.on('error', (id: Buffer | null, message: string) => {
				reports.push(id?.toString('hex') + ': ' + message);
				// A listener that lists again is not told again.
				relisted.push(ids());
				throw new Error('a listener that throws');
			});
			const report = (text: string): string =>
				first + ': Channel left out of the channel list: ' + text;
			expect(ids()).to.deep.equal([second]);
			expect(ids()).to.deep.equal([second]);
			expect(reports.splice(0)).to.deep.equal([report('Journal read failed')]);
			expect(relisted).to.deep.equal([[second]]);
			expect(() => f.info()).to.throw('Journal read failed');
			fault = 'disk I/O error';
			expect(ids()).to.deep.equal([second]);
			expect(reports.splice(0)).to.deep.equal([report('disk I/O error')]);
			fault = undefined;
			expect(ids()).to.deep.equal([first, second]);
			expect(reports).to.deep.equal([]);
			fault = 'disk I/O error';
			expect(ids()).to.deep.equal([second]);
			expect(reports).to.deep.equal([report('disk I/O error')]);
		});
	it('reports a malformed id and does not read it as the channel it decodes to (#2337)', () => {
		const { f, store, first, second } = listed();
		const malformed = second.toUpperCase();
		store.loadFinalOpeningIds = (): string[] => [malformed, first, second];
		const reports: [Buffer | null, string][] = [];
		f.manager.on('error', (id: Buffer | null, message: string) =>
			reports.push([id, message])
		);
		expect(
			f.manager.finalOpeningInfo().map((r) => r.channelId.toString('hex'))
		).to.deep.equal([first, second]);
		expect(reports).to.deep.equal([
			[
				null,
				'Channel left out of the channel list: Invalid final opening channel id ' +
					malformed
			]
		]);
	});
	it('throws when the listing itself cannot be read (#2337)', () => {
		const { f, store } = listed();
		store.loadFinalOpeningIds = (): never => {
			throw new Error('The database connection is not open');
		};
		expect(() => f.manager.finalOpeningInfo()).to.throw(
			'The database connection is not open'
		);
	});

	it('treats manual final funding confirmation as a request for live verification', async () => {
		const f = setup();
		let rechecks = 0;
		const node: LightningNode = Object.assign(
			Object.create(LightningNode.prototype),
			{
				channelManager: f.manager,
				chainWatcher: {
					recheckAllWatches: (): void => {
						rechecks++;
					}
				}
			}
		);
		f.manager.handlePeerReconnected(f.peer);
		await f.receive(MessageType.CHANNEL_REESTABLISH, f.reestablish());
		node.handleFundingConfirmed(f.channelId, f.displayTxid);
		expect(rechecks).to.equal(1);
		expect(f.info().state).to.equal('AWAITING_FUNDING_CONFIRMED');
		expect(f.sent.filter((m) => m.type === MessageType.CHANNEL_READY)).to.be
			.empty;
		f.manager.handleFundingConfirmed(f.channelId, f.displayTxid);
		expect(
			f.sent.filter((m) => m.type === MessageType.CHANNEL_READY)
		).to.have.length(1);
	});
	it('orders both ready messages behind the authenticated connection and local live funding depth', async () => {
		const f = setup();
		expect(f.manager.hasChannelWithPeer(f.peer)).to.equal(true);
		expect(f.manager.countChannelsWithPeer(f.peer)).to.equal(1);
		expect(f.manager.finalOpeningPeers()).to.deep.equal([f.peer]);
		f.manager.handlePeerReconnected(f.peer);
		expect(f.sent.map((m) => m.type)).to.deep.equal([
			MessageType.CHANNEL_REESTABLISH
		]);
		await f.receive(MessageType.CHANNEL_READY, f.remoteReady);
		expect(f.remote()).to.equal(null);
		await f.receive(MessageType.CHANNEL_REESTABLISH, f.reestablish());
		expect(f.peerNonce()).to.deep.equal(f.nonce);
		await f.receive(
			MessageType.CHANNEL_READY,
			f.remoteReady,
			alice.binding.nodeId
		);
		expect(f.remote()).to.equal(null);
		await f.receive(MessageType.CHANNEL_READY, f.remoteReady);
		expect(f.remote()).to.deep.equal(f.remoteReady);
		expect(f.info().state).to.equal('AWAITING_FUNDING_CONFIRMED');
		f.manager.handleFundingConfirmed(f.channelId, '00'.repeat(32) as TxidHex);
		expect(f.sent.filter((m) => m.type === MessageType.CHANNEL_READY)).to.be
			.empty;
		f.manager.handleFundingConfirmed(f.channelId, f.displayTxid);
		expect(
			f.sent
				.filter((m) => m.type === MessageType.CHANNEL_READY)
				.map((m) => m.payload)
		).to.deep.equal([f.localReady]);
		expect(f.info()).to.include({
			state: 'CHANNEL_READY',
			spendableOutboundMsat: 0n,
			htlcUsable: false
		});
		f.manager.handleFundingConfirmed(f.channelId, f.displayTxid);
		expect(
			f.sent.filter((m) => m.type === MessageType.CHANNEL_READY)
		).to.have.length(1);
		f.manager.forgetFinalFundingConfirmation(f.channelId);
		expect(f.info().state).to.equal('AWAITING_FUNDING_CONFIRMED');
		f.manager.handleFundingConfirmed(f.channelId, f.displayTxid);
		expect(
			f.sent
				.filter((m) => m.type === MessageType.CHANNEL_READY)
				.map((m) => m.payload)
		).to.deep.equal([f.localReady, f.localReady]);
	});

	it('renews the nonce on reconnect and suppresses a ready replay during a reorg or close', async () => {
		const f = setup();
		f.manager.handleFundingConfirmed(f.channelId, f.displayTxid);
		f.manager.handlePeerReconnected(f.peer);
		await f.receive(MessageType.CHANNEL_REESTABLISH, f.reestablish());
		await f.receive(MessageType.CHANNEL_READY, f.remoteReady);
		expect(f.info().state).to.equal('CHANNEL_READY');
		f.manager.handlePeerDisconnected(f.peer);
		expect(f.info().state).to.equal('AWAITING_REESTABLISH');
		f.manager.forgetFinalFundingConfirmation(f.channelId);
		f.manager.handlePeerReconnected(f.peer);
		const reconnects = f.sent
			.filter((m) => m.type === MessageType.CHANNEL_REESTABLISH)
			.map((m) =>
				decodeChannelReestablishMessage(m.payload, { finalTaproot: true })
			);
		expect(reconnects.every((m) => m.nextFundingTxid === undefined)).to.equal(
			true
		);
		expect(reconnects[0].nextLocalNonces![0].nonce).not.to.deep.equal(
			reconnects[1].nextLocalNonces![0].nonce
		);
		await f.receive(MessageType.CHANNEL_REESTABLISH, f.reestablish());
		expect(
			f.sent.filter((m) => m.type === MessageType.CHANNEL_READY)
		).to.have.length(1);
		f.manager.forceClose(f.channelId, Buffer.alloc(1));
		f.manager.handleFundingConfirmed(f.channelId, f.displayTxid);
		expect(
			f.sent.filter((m) => m.type === MessageType.CHANNEL_READY)
		).to.have.length(1);
		expect(f.info().state).to.equal('FORCE_CLOSED');
		expect(f.manager.hasChannelWithPeer(f.peer)).to.equal(false);
		expect(f.manager.finalOpeningPeers()).to.be.empty;
	});
	it('fails the funded channel before exposing readiness when the owner sends a nonce for another funding', async () => {
		const f = setup();
		f.manager.handlePeerReconnected(f.peer);
		await f.receive(
			MessageType.CHANNEL_REESTABLISH,
			f.reestablish(Buffer.alloc(32, 42)),
			alice.binding.nodeId
		);
		expect(f.info().state).to.equal('AWAITING_FUNDING_CONFIRMED');
		await f.receive(
			MessageType.CHANNEL_REESTABLISH,
			f.reestablish(Buffer.alloc(32, 42))
		);
		expect(f.info().state).to.equal('FORCE_CLOSED');
		expect(f.peerNonce()).to.equal(undefined);
		expect(f.sent.map((m) => m.type)).to.deep.equal([
			MessageType.CHANNEL_REESTABLISH,
			MessageType.ERROR
		]);
	});
});
