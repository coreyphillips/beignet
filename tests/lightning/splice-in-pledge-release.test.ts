/**
 * An ordinary splice-in hands back the wallet coins it selected as soon as
 * the splice dies before our tx_signatures leave (issue #2227), instead of
 * leaving them pledged and frozen until the funding provider's 10 minute
 * TTL. Each release case shows the coin selectable again straight away and
 * a second splice-in from the one-coin wallet going, and the coin is handed
 * back exactly once.
 *
 * The pins keep the pledge: once our tx_signatures have left, when a
 * disconnect keeps a splice past its commitment round, for an input marked
 * external, and for inputs the caller supplied (spliceInWithInputs, #592),
 * whose freezing the host owns.
 *
 * Most cases run a real LightningNode and a real WalletFundingProvider over
 * a one-coin mock wallet with real freeze bookkeeping, and drive the peer by
 * hand through ChannelManager.handleMessage. The cases that need a real
 * commitment round run two loopback nodes.
 */
import { expect } from 'chai';
import crypto from 'crypto';
import * as bitcoin from 'bitcoinjs-lib';
import * as ecc from '@bitcoinerlab/secp256k1';
import { ECPairFactory } from 'ecpair';
import { LightningNode } from '../../src/lightning/node/lightning-node';
import { Network } from '../../src/lightning/invoice/types';
import {
	Channel,
	ISpliceWalletInput
} from '../../src/lightning/channel/channel';
import { createOpenerState } from '../../src/lightning/channel/channel-state';
import {
	ChannelRole,
	ChannelState,
	DEFAULT_CHANNEL_CONFIG,
	HtlcDirection,
	HtlcState
} from '../../src/lightning/channel/types';
import { MessageType } from '../../src/lightning/message/types';
import { encodeTxAbortMessage } from '../../src/lightning/message/interactive-tx';
import { encodeStfuMessage } from '../../src/lightning/message/stfu';
import { encodeSpliceAckMessage } from '../../src/lightning/message/splice';
import { encodeErrorMessage } from '../../src/lightning/message/error';
import { IChannelBasepoints } from '../../src/lightning/keys/derivation';
import { getPublicKey } from '../../src/lightning/crypto/ecdh';
import { WalletFundingProvider } from '../../src/lightning/wallet/wallet-funding-provider';
import type { IFundingProvider } from '../../src/lightning/node/types';
import type { ChannelManager } from '../../src/lightning/channel/channel-manager';
import { writableState } from './helpers/writable-state';
import {
	createNode as createWorldNode,
	openReadyChannel,
	settle,
	waitFor
} from './helpers/async-world';

bitcoin.initEccLib(ecc);
const ECPair = ECPairFactory(ecc);
const network = bitcoin.networks.regtest;
const PEER = '02'.padEnd(66, 'ab');
const PEER2 = '03'.padEnd(66, 'cd');

interface IResultLike<T> {
	isErr: () => boolean;
	value: T;
}

function ok<T>(value: T): IResultLike<T> {
	return { isErr: (): boolean => false, value };
}

function makeBasepoints(seed: Buffer): IChannelBasepoints {
	const keys: Buffer[] = [];
	for (let i = 0; i < 5; i++) {
		keys.push(
			crypto
				.createHash('sha256')
				.update(seed)
				.update(Buffer.from([i]))
				.digest()
		);
	}
	return {
		fundingPubkey: getPublicKey(keys[0]),
		revocationBasepoint: getPublicKey(keys[1]),
		paymentBasepoint: getPublicKey(keys[2]),
		delayedPaymentBasepoint: getPublicKey(keys[3]),
		htlcBasepoint: getPublicKey(keys[4]),
		firstPerCommitmentPoint: Buffer.alloc(33)
	};
}

interface IMockWallet {
	wallet: Record<string, unknown>;
	frozen: Map<string, { freezeTag?: string }>;
	coin: string;
	coinTx: bitcoin.Transaction;
}

/**
 * A one-coin wallet with real freeze bookkeeping. A height of 0 marks the
 * coin unconfirmed.
 */
function makeWallet(value: number, height = 100): IMockWallet {
	const key = ECPair.makeRandom({ network });
	const pubkey = Buffer.from(key.publicKey);
	const payment = bitcoin.payments.p2wpkh({ pubkey, network });
	const coinTx = new bitcoin.Transaction();
	coinTx.version = 2;
	coinTx.addInput(crypto.randomBytes(32), 0);
	coinTx.addOutput(payment.output!, value);
	const utxos = [
		{
			address: payment.address!,
			path: "m/84'/0/0",
			tx_hash: coinTx.getId(),
			tx_pos: 0,
			value,
			height,
			publicKey: pubkey.toString('hex')
		}
	];
	const frozen = new Map<string, { freezeTag?: string }>();
	const wallet = {
		network: 'regtest',
		send: async (): Promise<IResultLike<string>> => ok(''),
		listUtxos: (): typeof utxos => utxos,
		getPrivateKey: (): string => key.toWIF(),
		getChangeAddress: async (): Promise<IResultLike<{ address: string }>> =>
			ok({ address: payment.address! }),
		isUtxoFrozen: (txid: string, index: number): boolean =>
			frozen.has(`${txid}:${index}`),
		freezeUtxo: async (p: {
			txid: string;
			index: number;
			tag?: string;
		}): Promise<IResultLike<string>> => {
			if (frozen.has(`${p.txid}:${p.index}`)) return ok('already frozen');
			frozen.set(`${p.txid}:${p.index}`, { freezeTag: p.tag });
			return ok('frozen');
		},
		unfreezeUtxo: async (p: {
			txid: string;
			index: number;
		}): Promise<IResultLike<string>> => {
			frozen.delete(`${p.txid}:${p.index}`);
			return ok('unfrozen');
		},
		listFrozenUtxos: (): Array<{
			tx_hash: string;
			tx_pos: number;
			freezeTag?: string;
		}> =>
			[...frozen.entries()].map(([k, v]) => ({
				tx_hash: k.split(':')[0],
				tx_pos: Number(k.split(':')[1]),
				...v
			})),
		electrum: {
			getTransactions: async (params: {
				txHashes: Array<{ tx_hash: string }>;
			}): Promise<IResultLike<unknown>> =>
				ok({
					data: params.txHashes.map((t) => ({
						data: { tx_hash: t.tx_hash },
						result: { txid: t.tx_hash, hex: coinTx.toHex() }
					}))
				})
		}
	};
	return { wallet, frozen, coin: `${coinTx.getId()}:0`, coinTx };
}

/** The real provider, with every release it is asked for counted. */
function spiedProvider(w: IMockWallet): {
	provider: WalletFundingProvider;
	releases: string[];
} {
	const provider = new WalletFundingProvider(w.wallet as never);
	const releases: string[] = [];
	const release = provider.releaseInputPledges.bind(provider);
	provider.releaseInputPledges = (
		outpoints: Array<{ txid: string; vout: number }>
	): Promise<void> => {
		releases.push(...outpoints.map((o) => `${o.txid}:${o.vout}`));
		return release(outpoints);
	};
	return { provider, releases };
}

/** A spendable input paying a fresh P2WPKH. */
function makeInput(external: boolean): {
	input: ISpliceWalletInput;
	outpoint: string;
} {
	const prevTx = new bitcoin.Transaction();
	prevTx.version = 2;
	prevTx.addInput(crypto.randomBytes(32), 0);
	prevTx.addOutput(
		bitcoin.payments.p2wpkh({ hash: crypto.randomBytes(20) }).output!,
		300_000
	);
	return {
		input: {
			prevTx: prevTx.toBuffer(),
			prevOutputIndex: 0,
			value: 300_000n,
			sequence: 0xfffffffd,
			confirmed: true,
			...(external ? { external: true } : {}),
			signWitness: (): Buffer[] => {
				throw new Error('not signed in this test');
			}
		},
		outpoint: `${prevTx.getId()}:0`
	};
}

const tick = (ms = 30): Promise<void> =>
	new Promise((resolve) => setTimeout(resolve, ms));

interface IManagerInternals {
	channels: Map<string, Channel>;
	channelPeers: Map<string, string>;
}

interface IChannelInternals {
	_spliceInInputs: { inputs: ISpliceWalletInput[] } | null;
}

/** A NORMAL ordinary channel injected straight into the node's manager. */
function injectChannel(
	manager: ChannelManager,
	peer: string,
	fundingSatoshis: bigint,
	role: ChannelRole
): { channel: Channel; channelId: Buffer; remote: IChannelBasepoints } {
	const chanSeed = crypto.randomBytes(32);
	const state = createOpenerState({
		temporaryChannelId: crypto.randomBytes(32),
		fundingSatoshis,
		pushMsat: 0n,
		localConfig: { ...DEFAULT_CHANNEL_CONFIG },
		localBasepoints: makeBasepoints(chanSeed),
		localPerCommitmentSeed: chanSeed
	});
	state.channelId = crypto.randomBytes(32);
	state.state = ChannelState.NORMAL;
	state.role = role;
	state.fundingTxid = crypto.randomBytes(32);
	state.fundingOutputIndex = 0;
	state.localBalanceMsat = fundingSatoshis * 1000n;
	state.remoteBalanceMsat = 0n;
	const remote = makeBasepoints(crypto.randomBytes(32));
	state.remoteBasepoints = remote;
	const channel = new Channel(state);
	const internals = manager as unknown as IManagerInternals;
	const idHex = state.channelId.toString('hex');
	internals.channels.set(idHex, channel);
	internals.channelPeers.set(idHex, peer);
	return { channel, channelId: state.channelId, remote };
}

interface ISetupOptions {
	fundingSatoshis?: bigint;
	coinHeight?: number;
	role?: ChannelRole;
	quiescenceTimeoutMs?: number;
	provider?: (w: IMockWallet) => IFundingProvider;
}

function setup(opts: ISetupOptions = {}): {
	node: LightningNode;
	manager: ChannelManager;
	channel: Channel;
	channelId: Buffer;
	remote: IChannelBasepoints;
	other: { channel: Channel; channelId: Buffer };
	errors: string[];
	outbound: MessageType[];
	aborted: string[];
	provider: WalletFundingProvider;
	releases: string[];
	w: IMockWallet;
	pledged: () => boolean;
	frozen: () => boolean;
} {
	const w = makeWallet(500_000, opts.coinHeight ?? 100);
	const spied = spiedProvider(w);
	const seed = crypto.createHash('sha256').update('pledge-release').digest();
	const node = new LightningNode({
		nodePrivateKey: crypto
			.createHash('sha256')
			.update('pledge-release-priv')
			.digest(),
		channelBasepoints: makeBasepoints(seed),
		perCommitmentSeed: seed,
		fundingPrivkey: crypto
			.createHash('sha256')
			.update(seed)
			.update(Buffer.from([0]))
			.digest(),
		network: Network.REGTEST,
		fundingProvider: opts.provider ? opts.provider(w) : spied.provider,
		...(opts.quiescenceTimeoutMs !== undefined
			? { quiescenceTimeoutMs: opts.quiescenceTimeoutMs }
			: {})
	});
	const errors: string[] = [];
	node.on('node:error', (e: { code: string; message: string }) =>
		errors.push(`${e.code}: ${e.message}`)
	);
	const manager = node.getChannelManager();
	const main = injectChannel(
		manager,
		PEER,
		opts.fundingSatoshis ?? 1_000_000n,
		opts.role ?? ChannelRole.OPENER
	);
	// A second channel to another peer, for the cases whose first channel
	// cannot splice again right after the death (reconnecting, a peer-owned
	// quiescence, a parked request).
	const other = injectChannel(manager, PEER2, 1_000_000n, ChannelRole.OPENER);
	const outbound: MessageType[] = [];
	manager.on('message:outbound', (_p: string, type: MessageType) =>
		outbound.push(type)
	);
	const aborted: string[] = [];
	node.on('splice:aborted', (d: { reason: string }) => aborted.push(d.reason));
	const pledgeMap = (
		spied.provider as unknown as { pledged: Map<string, number> }
	).pledged;
	return {
		node,
		manager,
		channel: main.channel,
		channelId: main.channelId,
		remote: main.remote,
		other,
		errors,
		outbound,
		aborted,
		provider: spied.provider,
		releases: spied.releases,
		w,
		pledged: (): boolean => pledgeMap.has(w.coin),
		frozen: (): boolean => w.frozen.has(w.coin)
	};
}

type Env = ReturnType<typeof setup>;

function peerStfu(env: Env, initiator = false): void {
	env.manager.handleMessage(
		PEER,
		MessageType.STFU,
		encodeStfuMessage({ channelId: env.channelId, initiator })
	);
}

function peerError(env: Env, why: string): void {
	env.manager.handleMessage(
		PEER,
		MessageType.ERROR,
		encodeErrorMessage({ channelId: env.channelId, data: Buffer.from(why) })
	);
}

function peerTxAbort(env: Env, why: string): void {
	env.manager.handleMessage(
		PEER,
		MessageType.TX_ABORT,
		encodeTxAbortMessage({ channelId: env.channelId, data: Buffer.from(why) })
	);
}

function peerSpliceAck(
	env: Env,
	opts: {
		requireConfirmedInputs?: boolean;
		relativeSatoshis?: bigint;
		conversion?: { termsDigest: Buffer; targetType: Buffer };
	} = {}
): void {
	env.manager.handleMessage(
		PEER,
		MessageType.SPLICE_ACK,
		encodeSpliceAckMessage({
			channelId: env.channelId,
			fundingPubkey: env.remote.fundingPubkey,
			relativeSatoshis: opts.relativeSatoshis ?? 0n,
			...(opts.requireConfirmedInputs ? { requireConfirmedInputs: true } : {}),
			...(opts.conversion ? { conversion: opts.conversion } : {})
		})
	);
}

/** Start a splice-in, see its coin pledged and its stfu on the wire. */
async function toStfu(env: Env): Promise<void> {
	expect(env.node.spliceIn(env.channelId, 100_000n, 253).ok).to.equal(true);
	await tick();
	expect(env.pledged(), 'coin pledged by the selection').to.equal(true);
	expect(env.frozen(), 'coin frozen in the wallet').to.equal(true);
	expect(env.outbound).to.include(MessageType.STFU);
}

/** Start a splice-in and walk it to splice_init on the wire. */
async function toSpliceInit(env: Env): Promise<void> {
	await toStfu(env);
	peerStfu(env);
	await tick(5);
	expect(env.channel.getState()).to.equal(ChannelState.SPLICING);
	expect(env.outbound).to.include(MessageType.SPLICE);
}

/** Handed back at once, exactly once, with no wait for the TTL. */
async function expectReleased(env: Env): Promise<void> {
	await tick(5);
	expect(env.pledged(), 'pledge released').to.equal(false);
	expect(env.frozen(), 'wallet freeze lifted').to.equal(false);
	expect(
		env.releases.filter((r) => r === env.w.coin),
		'coin handed back exactly once'
	).to.deep.equal([env.w.coin]);
}

/** A second splice-in from the one-coin wallet selects the coin and goes. */
async function expectSecondSpliceInGoes(
	env: Env,
	channelId = env.channelId,
	amount = 50_000n
): Promise<void> {
	const before = env.errors.length;
	const stfus = env.outbound.filter((t) => t === MessageType.STFU).length;
	const r = env.node.spliceIn(channelId, amount, 253);
	expect(r.ok, `second spliceIn: ${r.error ?? ''}`).to.equal(true);
	await tick();
	expect(env.errors.slice(before), 'no SPLICE_IN_FAILED').to.deep.equal([]);
	expect(env.pledged(), 'the coin funds the second splice-in').to.equal(true);
	expect(
		env.outbound.filter((t) => t === MessageType.STFU).length,
		'the second splice-in drove quiescence'
	).to.be.above(stfus);
}

describe('Ordinary splice-in pledge release (issue #2227)', function () {
	this.timeout(30_000);

	describe('a session that dies before our tx_signatures', function () {
		it('releases on a peer tx_abort answering splice_init', async function () {
			const env = setup();
			try {
				await toSpliceInit(env);
				peerTxAbort(env, 'refused at splice_init');
				await tick(5);
				expect(env.channel.getState()).to.equal(ChannelState.NORMAL);
				expect(env.aborted).to.deep.equal(['peer sent tx_abort']);
				await expectReleased(env);
				await expectSecondSpliceInGoes(env);
			} finally {
				env.node.destroy();
			}
		});

		it('releases on a peer tx_abort after splice_ack, mid construction', async function () {
			const env = setup();
			try {
				await toSpliceInit(env);
				peerSpliceAck(env);
				await tick(5);
				expect(env.outbound, 'our tx_add_input went out').to.include(
					MessageType.TX_ADD_INPUT
				);
				peerTxAbort(env, 'refused mid construction');
				await tick(5);
				expect(env.channel.getState()).to.equal(ChannelState.NORMAL);
				await expectReleased(env);
				await expectSecondSpliceInGoes(env);
			} finally {
				env.node.destroy();
			}
		});

		it('releases on our own abort at splice_ack: the peer requires confirmed inputs', async function () {
			const env = setup({ coinHeight: 0 });
			try {
				await toSpliceInit(env);
				peerSpliceAck(env, { requireConfirmedInputs: true });
				await tick(5);
				expect(env.channel.getState()).to.equal(ChannelState.NORMAL);
				expect(env.outbound).to.include(MessageType.TX_ABORT);
				await expectReleased(env);
				await expectSecondSpliceInGoes(env);
			} finally {
				env.node.destroy();
			}
		});

		it('releases on our own abort at splice_ack: the combined capacity passes the cap', async function () {
			const env = setup();
			try {
				await toSpliceInit(env);
				peerSpliceAck(env, { relativeSatoshis: 16_000_000n });
				await tick(5);
				expect(env.channel.getState()).to.equal(ChannelState.NORMAL);
				expect(env.outbound).to.include(MessageType.TX_ABORT);
				await expectReleased(env);
				await expectSecondSpliceInGoes(env);
			} finally {
				env.node.destroy();
			}
		});

		it('releases on our own abort at splice_ack: the ack carries an asset conversion', async function () {
			// The conversion arm (#2151) is for final channels only, so an
			// ordinary splice unwinds through the same abort.
			const env = setup();
			try {
				await toSpliceInit(env);
				peerSpliceAck(env, {
					conversion: {
						termsDigest: crypto.randomBytes(32),
						targetType: Buffer.from([0x02, 0x00])
					}
				});
				await tick(5);
				expect(env.channel.getState()).to.equal(ChannelState.NORMAL);
				expect(env.outbound).to.include(MessageType.TX_ABORT);
				await expectReleased(env);
				await expectSecondSpliceInGoes(env);
			} finally {
				env.node.destroy();
			}
		});

		it('releases on an operator abort after splice_init', async function () {
			const env = setup();
			try {
				await toSpliceInit(env);
				expect(env.manager.abortSplice(env.channelId, 'operator').ok).to.equal(
					true
				);
				await expectReleased(env);
				// The abort waits for the peer's echo before another splice.
				peerTxAbort(env, 'echo');
				await tick(5);
				await expectSecondSpliceInGoes(env);
			} finally {
				env.node.destroy();
			}
		});

		it('releases on an operator abort while waiting for the peer stfu', async function () {
			const env = setup();
			try {
				await toStfu(env);
				expect(env.manager.abortSplice(env.channelId, 'operator').ok).to.equal(
					true
				);
				expect(env.aborted).to.have.length(1);
				await expectReleased(env);
				await expectSecondSpliceInGoes(env, env.other.channelId);
				// The peer's stfu now completes the handshake: the cancelled
				// request opens its splice and aborts it at once. Its coins went
				// back at the cancel, so the unwind must not release the coin
				// the second splice-in holds now.
				peerStfu(env);
				await tick(5);
				expect(env.outbound).to.include(MessageType.SPLICE);
				expect(env.channel.getState()).to.equal(ChannelState.NORMAL);
				expect(env.pledged(), 'the second splice-in keeps its coin').to.equal(
					true
				);
				expect(env.releases.filter((r) => r === env.w.coin)).to.have.length(1);
			} finally {
				env.node.destroy();
			}
		});

		it('releases on a disconnect during negotiation, before the commitment round', async function () {
			const env = setup();
			try {
				await toSpliceInit(env);
				peerSpliceAck(env);
				await tick(5);
				env.manager.handlePeerDisconnected(PEER);
				expect(env.channel.getState()).to.equal(
					ChannelState.AWAITING_REESTABLISH
				);
				await expectReleased(env);
				await expectSecondSpliceInGoes(env, env.other.channelId);
			} finally {
				env.node.destroy();
			}
		});

		it('releases on a peer BOLT 1 error during negotiation', async function () {
			const env = setup();
			try {
				await toSpliceInit(env);
				peerSpliceAck(env);
				await tick(5);
				peerError(env, 'splice negotiation failed');
				await tick(5);
				expect(env.channel.getState()).to.not.equal(ChannelState.SPLICING);
				await expectReleased(env);
				await expectSecondSpliceInGoes(env, env.other.channelId);
			} finally {
				env.node.destroy();
			}
		});

		it('releases on a peer BOLT 1 error while waiting for the peer stfu', async function () {
			const env = setup();
			try {
				await toStfu(env);
				peerError(env, 'no quiescence today');
				await tick(5);
				await expectReleased(env);
				await expectSecondSpliceInGoes(env, env.other.channelId);
			} finally {
				env.node.destroy();
			}
		});
	});

	describe('a request that drops before a session exists', function () {
		it('releases when a concurrent stfu loses the funder tie-break', async function () {
			const env = setup({ role: ChannelRole.ACCEPTOR });
			try {
				await toStfu(env);
				peerStfu(env, true);
				await tick(5);
				expect(env.channel.getState()).to.equal(ChannelState.NORMAL);
				expect(env.outbound).to.not.include(MessageType.SPLICE);
				await expectReleased(env);
				await expectSecondSpliceInGoes(env, env.other.channelId);
			} finally {
				env.node.destroy();
			}
		});

		it('releases when the request is refused beside a peer-owned quiescence', async function () {
			const env = setup();
			try {
				expect(env.node.spliceIn(env.channelId, 100_000n, 253).ok).to.equal(
					true
				);
				// The peer's stfu lands while the wallet is still selecting.
				peerStfu(env, true);
				await tick();
				expect(
					env.errors.some((e) => e.startsWith('SPLICE_IN_FAILED')),
					'refused'
				).to.equal(true);
				await expectReleased(env);
				await expectSecondSpliceInGoes(env, env.other.channelId);
			} finally {
				env.node.destroy();
			}
		});

		it('releases when the request is refused beside a parked request', async function () {
			const env = setup();
			try {
				expect(env.node.spliceIn(env.channelId, 100_000n, 253).ok).to.equal(
					true
				);
				// Another request parks on our stfu while the wallet is selecting.
				env.channel.setSpliceInInputs(
					[makeInput(false).input],
					bitcoin.payments.p2wpkh({ hash: crypto.randomBytes(20) }).output!
				);
				expect(
					env.manager.initiateSplice(env.channelId, 50_000n, 253).ok
				).to.equal(true);
				expect(env.outbound).to.include(MessageType.STFU);
				await tick();
				expect(
					env.errors.some((e) => e.startsWith('SPLICE_IN_FAILED')),
					'refused'
				).to.equal(true);
				await expectReleased(env);
				await expectSecondSpliceInGoes(env, env.other.channelId);
			} finally {
				env.node.destroy();
			}
		});

		it('releases when quiescence cannot start', async function () {
			const env = setup();
			try {
				expect(env.node.spliceIn(env.channelId, 100_000n, 253).ok).to.equal(
					true
				);
				// A commitment comes due while the wallet is selecting.
				writableState(env.channel).needsCommitment = true;
				await tick();
				expect(
					env.errors.some((e) => e.startsWith('SPLICE_IN_FAILED')),
					'refused'
				).to.equal(true);
				expect(env.outbound).to.not.include(MessageType.STFU);
				await expectReleased(env);
				writableState(env.channel).needsCommitment = false;
				await expectSecondSpliceInGoes(env);
			} finally {
				env.node.destroy();
			}
		});

		it('releases on a disconnect while waiting for the peer stfu', async function () {
			const env = setup();
			try {
				await toStfu(env);
				env.manager.handlePeerDisconnected(PEER);
				await expectReleased(env);
				await expectSecondSpliceInGoes(env, env.other.channelId);
			} finally {
				env.node.destroy();
			}
		});

		it('releases when the quiescence timeout disconnects while waiting for the peer stfu', async function () {
			const env = setup({ quiescenceTimeoutMs: 40 });
			try {
				// A committed HTLC: BOLT 2 disconnects a quiescence that holds it.
				writableState(env.channel).htlcs.set('offered-0', {
					id: 0n,
					amountMsat: 1_000_000n,
					paymentHash: crypto.randomBytes(32),
					cltvExpiry: 500_000,
					onionRoutingPacket: Buffer.alloc(1366),
					direction: HtlcDirection.OFFERED,
					state: HtlcState.COMMITTED
				});
				const timeouts: string[] = [];
				env.manager.on('quiescence:timeout', (id: string) => timeouts.push(id));
				await toStfu(env);
				await waitFor(
					() => env.channel.getState() === ChannelState.AWAITING_REESTABLISH,
					'the timeout disconnect'
				);
				expect(timeouts).to.deep.equal([env.channelId.toString('hex')]);
				await expectReleased(env);
				await expectSecondSpliceInGoes(env, env.other.channelId);
			} finally {
				env.node.destroy();
			}
		});

		it('releases when initiateSplice refuses after selection (funding cap), and forgets the request', async function () {
			// 16_700_000 + 100_000 passes the 2^24 - 1 cap. The node's own
			// preflight does not check it, so the refusal comes from the
			// channel after the coin was selected and pledged.
			const env = setup({ fundingSatoshis: 16_700_000n });
			try {
				expect(env.node.spliceIn(env.channelId, 100_000n, 253).ok).to.equal(
					true
				);
				await tick();
				expect(env.errors.some((e) => /exceeds maximum/.test(e))).to.equal(
					true
				);
				expect(env.outbound).to.not.include(MessageType.STFU);
				await expectReleased(env);
				expect(
					(env.channel as unknown as IChannelInternals)._spliceInInputs,
					'the refused request is not left on the channel'
				).to.equal(null);
				await expectSecondSpliceInGoes(env);
			} finally {
				env.node.destroy();
			}
		});

		it('releases when initiateSplice refuses after selection (reserve rule), and forgets the request', async function () {
			const env = setup();
			try {
				// Nothing on our side: a 1_000 sat splice-in with change ends
				// below the reserve, so the issue #423 rule refuses it.
				writableState(env.channel).localBalanceMsat = 0n;
				writableState(env.channel).remoteBalanceMsat = 1_000_000_000n;
				expect(env.node.spliceIn(env.channelId, 1_000n, 253).ok).to.equal(true);
				await tick();
				expect(env.errors.some((e) => /channel reserve/.test(e))).to.equal(
					true
				);
				await expectReleased(env);
				expect(
					(env.channel as unknown as IChannelInternals)._spliceInInputs,
					'the refused request is not left on the channel'
				).to.equal(null);
				await expectSecondSpliceInGoes(env);
			} finally {
				env.node.destroy();
			}
		});
	});

	describe('a real commitment round between two nodes', function () {
		interface IPair {
			alice: LightningNode;
			bob: LightningNode;
			channelId: Buffer;
			w: IMockWallet;
			releases: string[];
			pledged: () => boolean;
			/** Message types from bob that never reach alice. */
			heldFromBob: Set<number>;
			/** Message types from alice that never reach bob. */
			heldFromAlice: Set<number>;
			fromAlice: number[];
			cut: { val: boolean };
		}

		async function pair(seed: number): Promise<IPair> {
			const w = makeWallet(500_000);
			const spied = spiedProvider(w);
			const alice = createWorldNode(seed, undefined, {
				fundingProvider: spied.provider
			});
			const bob = createWorldNode(seed + 1);
			const heldFromBob = new Set<number>();
			const heldFromAlice = new Set<number>();
			const fromAlice: number[] = [];
			const cut = { val: false };
			alice.on('message:outbound', (pk: string, t: number, p: Buffer) => {
				if (cut.val || pk !== bob.getNodeId()) return;
				fromAlice.push(t);
				if (heldFromAlice.has(t)) return;
				bob.handlePeerMessage(alice.getNodeId(), t, p);
			});
			bob.on('message:outbound', (pk: string, t: number, p: Buffer) => {
				if (cut.val || pk !== alice.getNodeId() || heldFromBob.has(t)) return;
				alice.handlePeerMessage(bob.getNodeId(), t, p);
			});
			const channelId = await openReadyChannel(alice, bob);
			const pledgeMap = (
				spied.provider as unknown as { pledged: Map<string, number> }
			).pledged;
			return {
				alice,
				bob,
				channelId,
				w,
				releases: spied.releases,
				pledged: (): boolean => pledgeMap.has(w.coin),
				heldFromBob,
				heldFromAlice,
				fromAlice,
				cut
			};
		}

		/** Splice in and stop where the peer's tx_signatures would land. */
		async function toCommitmentRound(p: IPair): Promise<void> {
			p.heldFromBob.add(MessageType.TX_SIGNATURES);
			expect(p.alice.spliceIn(p.channelId, 100_000n, 253).ok).to.equal(true);
			await waitFor(
				() => p.fromAlice.includes(MessageType.COMMITMENT_SIGNED),
				'our splice commitment_signed'
			);
			await settle();
			expect(p.pledged(), 'coin pledged').to.equal(true);
			expect(p.fromAlice).to.not.include(MessageType.TX_SIGNATURES);
		}

		function abortFromBob(p: IPair): void {
			p.cut.val = true;
			p.alice.handlePeerMessage(
				p.bob.getNodeId(),
				MessageType.TX_ABORT,
				encodeTxAbortMessage({
					channelId: p.channelId,
					data: Buffer.from('changed my mind')
				})
			);
		}

		it('releases on a peer tx_abort after the commitment round, before our tx_signatures', async function () {
			const p = await pair(22_270);
			try {
				await toCommitmentRound(p);
				abortFromBob(p);
				await settle();
				const channel = p.alice.getRawChannel(p.channelId)!;
				expect(channel.getState()).to.equal(ChannelState.NORMAL);
				expect(p.pledged(), 'pledge released').to.equal(false);
				expect(p.w.frozen.has(p.w.coin)).to.equal(false);
				expect(
					p.releases.filter((r) => r === p.w.coin),
					'coin handed back exactly once'
				).to.deep.equal([p.w.coin]);
				// The one coin funds the next splice-in at once.
				const before = p.fromAlice.length;
				p.cut.val = false;
				expect(p.alice.spliceIn(p.channelId, 50_000n, 253).ok).to.equal(true);
				await waitFor(() => p.pledged(), 'the second selection');
				expect(p.fromAlice.slice(before)).to.include(MessageType.STFU);
			} finally {
				p.alice.destroy();
				p.bob.destroy();
			}
		});

		it('releases on a peer tx_abort after a reconnect resumed the unsigned splice', async function () {
			const p = await pair(22_320);
			try {
				await toCommitmentRound(p);
				p.cut.val = true;
				p.alice.getChannelManager().handlePeerDisconnected(p.bob.getNodeId());
				p.bob.getChannelManager().handlePeerDisconnected(p.alice.getNodeId());
				await settle();
				expect(p.pledged(), 'kept across the disconnect').to.equal(true);
				// Both reestablish messages cross, as on a real socket.
				const queue: Array<() => void> = [];
				const capture = { on: true };
				p.alice.on('message:outbound', (pk: string, t: number, b: Buffer) => {
					if (!capture.on || pk !== p.bob.getNodeId()) return;
					p.fromAlice.push(t);
					queue.push(() => p.bob.handlePeerMessage(p.alice.getNodeId(), t, b));
				});
				p.bob.on('message:outbound', (pk: string, t: number, b: Buffer) => {
					if (!capture.on || pk !== p.alice.getNodeId()) return;
					if (p.heldFromBob.has(t)) return;
					queue.push(() => p.alice.handlePeerMessage(p.bob.getNodeId(), t, b));
				});
				p.alice.getChannelManager().handlePeerReconnected(p.bob.getNodeId());
				p.bob.getChannelManager().handlePeerReconnected(p.alice.getNodeId());
				capture.on = false;
				p.cut.val = false;
				for (const deliver of queue) deliver();
				await settle();
				const channel = p.alice.getRawChannel(p.channelId)!;
				expect(channel.getState(), 'resumed').to.equal(ChannelState.SPLICING);
				expect(p.fromAlice).to.include(MessageType.CHANNEL_REESTABLISH);
				expect(p.fromAlice, 'ours never left').to.not.include(
					MessageType.TX_SIGNATURES
				);
				expect(p.pledged(), 'kept after the reconnect').to.equal(true);
				abortFromBob(p);
				await settle();
				expect(channel.getState()).to.equal(ChannelState.NORMAL);
				expect(p.pledged(), 'pledge released').to.equal(false);
				expect(
					p.releases.filter((r) => r === p.w.coin),
					'coin handed back exactly once'
				).to.deep.equal([p.w.coin]);
			} finally {
				p.alice.destroy();
				p.bob.destroy();
			}
		});

		it('pin: keeps the pledge once our tx_signatures have left', async function () {
			const p = await pair(22_280);
			try {
				p.heldFromAlice.add(MessageType.TX_SIGNATURES);
				expect(p.alice.spliceIn(p.channelId, 100_000n, 253).ok).to.equal(true);
				await waitFor(
					() => p.fromAlice.includes(MessageType.TX_SIGNATURES),
					'our tx_signatures'
				);
				await settle();
				abortFromBob(p);
				await settle();
				expect(p.pledged(), 'pledge kept').to.equal(true);
				expect(p.w.frozen.has(p.w.coin)).to.equal(true);
				expect(p.releases).to.not.include(p.w.coin);
			} finally {
				p.alice.destroy();
				p.bob.destroy();
			}
		});

		it('releases on a peer BOLT 1 error after the commitment round, before our tx_signatures', async function () {
			const p = await pair(22_300);
			try {
				await toCommitmentRound(p);
				expect(
					p.alice.getRawChannel(p.channelId)!.getFullState().spliceInFlight
				).to.not.equal(null);
				p.cut.val = true;
				p.alice.handlePeerMessage(
					p.bob.getNodeId(),
					MessageType.ERROR,
					encodeErrorMessage({
						channelId: p.channelId,
						data: Buffer.from('changed my mind')
					})
				);
				await settle();
				// The force close the error drives then takes the freed coin as
				// its anchor CPFP fee input, so the pledge it holds is a new one.
				expect(
					p.releases.filter((r) => r === p.w.coin),
					'coin handed back exactly once'
				).to.deep.equal([p.w.coin]);
			} finally {
				p.alice.destroy();
				p.bob.destroy();
			}
		});

		it('pin: a peer BOLT 1 error keeps the pledge once our tx_signatures have left', async function () {
			const p = await pair(22_310);
			try {
				p.heldFromAlice.add(MessageType.TX_SIGNATURES);
				expect(p.alice.spliceIn(p.channelId, 100_000n, 253).ok).to.equal(true);
				await waitFor(
					() => p.fromAlice.includes(MessageType.TX_SIGNATURES),
					'our tx_signatures'
				);
				await settle();
				p.cut.val = true;
				p.alice.handlePeerMessage(
					p.bob.getNodeId(),
					MessageType.ERROR,
					encodeErrorMessage({
						channelId: p.channelId,
						data: Buffer.from('gone')
					})
				);
				await settle();
				expect(p.pledged(), 'pledge kept').to.equal(true);
				expect(p.w.frozen.has(p.w.coin)).to.equal(true);
				expect(p.releases).to.not.include(p.w.coin);
			} finally {
				p.alice.destroy();
				p.bob.destroy();
			}
		});

		it('pin: keeps the pledge when a disconnect keeps the splice past its commitment round', async function () {
			const p = await pair(22_290);
			try {
				await toCommitmentRound(p);
				p.cut.val = true;
				p.alice.getChannelManager().handlePeerDisconnected(p.bob.getNodeId());
				await settle();
				const state = p.alice.getRawChannel(p.channelId)!.getFullState();
				expect(state.state).to.equal(ChannelState.AWAITING_REESTABLISH);
				expect(state.preReestablishState).to.equal(ChannelState.SPLICING);
				expect(p.pledged(), 'pledge kept').to.equal(true);
				expect(p.w.frozen.has(p.w.coin)).to.equal(true);
				expect(p.releases).to.not.include(p.w.coin);
			} finally {
				p.alice.destroy();
				p.bob.destroy();
			}
		});
	});

	describe('inputs whose freezing the host owns', function () {
		it('pin: an external input from the provider is never released, on an abort or a refusal', async function () {
			const ours = makeInput(false);
			const theirs = makeInput(true);
			const released: string[] = [];
			const provider = (): IFundingProvider =>
				({
					selectSpliceInputs: async (): Promise<{
						inputs: ISpliceWalletInput[];
						changeScript: Buffer;
					}> => ({
						inputs: [ours.input, theirs.input],
						changeScript: bitcoin.payments.p2wpkh({
							hash: crypto.randomBytes(20)
						}).output!
					}),
					releaseInputPledges: async (
						outpoints: Array<{ txid: string; vout: number }>
					): Promise<void> => {
						released.push(...outpoints.map((o) => `${o.txid}:${o.vout}`));
					}
				}) as unknown as IFundingProvider;
			const env = setup({ provider });
			try {
				expect(env.node.spliceIn(env.channelId, 100_000n, 253).ok).to.equal(
					true
				);
				await tick();
				peerStfu(env);
				await tick(5);
				expect(env.channel.getState()).to.equal(ChannelState.SPLICING);
				peerTxAbort(env, 'refused at splice_init');
				await tick(5);
				expect(env.channel.getState()).to.equal(ChannelState.NORMAL);
				expect(released, 'abort').to.not.include(theirs.outpoint);
			} finally {
				env.node.destroy();
			}
			const capped = setup({ provider, fundingSatoshis: 16_700_000n });
			try {
				expect(
					capped.node.spliceIn(capped.channelId, 100_000n, 253).ok
				).to.equal(true);
				await tick();
				expect(capped.errors.some((e) => /exceeds maximum/.test(e))).to.equal(
					true
				);
				expect(released, 'refusal').to.not.include(theirs.outpoint);
			} finally {
				capped.node.destroy();
			}
		});

		it('pin: caller-supplied inputs (spliceInWithInputs) keep the pledge the host placed, on an abort or a refusal', async function () {
			const env = setup();
			try {
				// The host selected and froze the coin itself, then supplied it.
				const selection = await env.provider.selectSpliceInputs(100_000n, 253);
				expect(env.pledged()).to.equal(true);
				expect(
					env.node.spliceInWithInputs(
						env.channelId,
						100_000n,
						selection.inputs,
						selection.changeScript,
						253
					).ok
				).to.equal(true);
				peerStfu(env);
				await tick(5);
				expect(env.channel.getState()).to.equal(ChannelState.SPLICING);
				peerTxAbort(env, 'refused at splice_init');
				await tick(5);
				expect(env.channel.getState()).to.equal(ChannelState.NORMAL);
				expect(env.pledged(), 'abort keeps the host pledge').to.equal(true);
				expect(env.frozen()).to.equal(true);
				expect(env.releases).to.not.include(env.w.coin);
			} finally {
				env.node.destroy();
			}
			const capped = setup({ fundingSatoshis: 16_700_000n });
			try {
				const selection = await capped.provider.selectSpliceInputs(
					100_000n,
					253
				);
				const r = capped.node.spliceInWithInputs(
					capped.channelId,
					100_000n,
					selection.inputs,
					selection.changeScript,
					253
				);
				expect(r.ok).to.equal(false);
				expect(r.error).to.match(/exceeds maximum/);
				await tick(5);
				expect(capped.pledged(), 'refusal keeps the host pledge').to.equal(
					true
				);
				expect(capped.releases).to.not.include(capped.w.coin);
			} finally {
				capped.node.destroy();
			}
		});
	});
});
