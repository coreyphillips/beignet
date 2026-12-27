/**
 * An ordinary splice-in must not fund itself with a wallet coin that a
 * confirmed anchor fee bump already spent (issue #2246). The wallet's coin
 * list is a cache: on mainnet it still held a coin the anchor child of a
 * force close had spent and confirmed hours before, the coin's own parent was
 * still retrievable, and no pledge was left on it, so the selection took it
 * and the splice was refused with bad-txns-inputs-missingorspent.
 *
 * Each case runs the real WalletFundingProvider over a mock wallet whose
 * coin list stays stale while a separate chain model answers the server's
 * unspent list for each script. The node case runs a real LightningNode with
 * a NORMAL channel injected into its manager, as the #2227 tests do.
 *
 * The second suite holds the other users of that list to the same check: fee
 * bumps, v2 open contributions and the quotes (issue #2257).
 */
import { expect } from 'chai';
import crypto from 'crypto';
import net from 'net';
import sinon from 'sinon';
import tls from 'tls';
import * as bitcoin from 'bitcoinjs-lib';
import * as ecc from '@bitcoinerlab/secp256k1';
import { ECPairFactory } from 'ecpair';
import { LightningNode } from '../../src/lightning/node/lightning-node';
import { Network } from '../../src/lightning/invoice/types';
import { Channel } from '../../src/lightning/channel/channel';
import { createOpenerState } from '../../src/lightning/channel/channel-state';
import {
	ChannelRole,
	ChannelState,
	DEFAULT_CHANNEL_CONFIG
} from '../../src/lightning/channel/types';
import { MessageType } from '../../src/lightning/message/types';
import { IChannelBasepoints } from '../../src/lightning/keys/derivation';
import { getPublicKey } from '../../src/lightning/crypto/ecdh';
import { WalletFundingProvider } from '../../src/lightning/wallet/wallet-funding-provider';
import type { ChannelManager } from '../../src/lightning/channel/channel-manager';
import {
	EAddressType,
	EAvailableNetworks,
	EProtocol,
	IGetUtxosResponse,
	IUtxo,
	Result,
	Wallet,
	createMemoryStorage,
	err as walletErr,
	ok as walletOk
} from '../../src';

bitcoin.initEccLib(ecc);
const ECPair = ECPairFactory(ecc);
const network = bitcoin.networks.regtest;
const PEER = '02'.padEnd(66, 'ab');

interface IResultLike {
	isErr: () => boolean;
	isOk: () => boolean;
	value?: unknown;
	error?: { message: string };
}

const ok = (value: unknown): IResultLike => ({
	isErr: (): boolean => false,
	isOk: (): boolean => true,
	value
});

const fail = (message: string): IResultLike => ({
	isErr: (): boolean => true,
	isOk: (): boolean => false,
	error: { message }
});

interface ICoin {
	address: string;
	path: string;
	tx_hash: string;
	tx_pos: number;
	value: number;
	height: number;
	publicKey: string;
	scriptHash: string;
}

const scriptHashOf = (script: Buffer): string =>
	Buffer.from(bitcoin.crypto.sha256(script)).reverse().toString('hex');

const outpoint = (coin: { tx_hash: string; tx_pos: number }): string =>
	`${coin.tx_hash}:${coin.tx_pos}`;

/**
 * A wallet whose coin list is the stale cache, and a chain the server
 * answers from. Freezes are kept for real, so pledges can be read back.
 */
function makeWallet(
	coins: Array<{
		value: number;
		height?: number;
		/** Pay the script of the coin at this index (address reuse). */
		sameScriptAs?: number;
	}>
): {
	wallet: Record<string, unknown>;
	cache: ICoin[];
	/** The last scan issued, and the one the cache shows. */
	scans: { issued: number; applied: number };
	frozen: Map<string, { freezeTag?: string }>;
	chain: {
		/** Outputs the server lists unspent now. */
		unspent: Map<string, ICoin>;
		/** Unspent-list reads, and the script hashes each asked for. */
		reads: string[][];
		/** Answer every read with this error instead. */
		failWith?: string;
		/** A block holding this transaction: its inputs leave the set. */
		confirm(tx: bitcoin.Transaction, height: number): void;
		/** A reorg that drops it: its inputs come back, its outputs go. */
		undo(tx: bitcoin.Transaction): void;
	};
	/** A fresh wallet script paying `value`, as the child's change. */
	changeScript: Buffer;
	changeAddress: string;
	changeWif: string;
} {
	const wifByPath = new Map<string, string>();
	const hexByTxid = new Map<string, string>();
	const cache: ICoin[] = [];
	coins.forEach((c, i): void => {
		const k = c.sameScriptAs ?? i;
		const key = ECPair.fromPrivateKey(
			crypto.createHash('sha256').update(`spent-input-${k}`).digest(),
			{ network }
		);
		const pubkey = Buffer.from(key.publicKey);
		const payment = bitcoin.payments.p2wpkh({ pubkey, network });
		const path = `m/84'/1'/0'/0/${k}`;
		wifByPath.set(path, key.toWIF());
		const parent = new bitcoin.Transaction();
		parent.version = 2;
		parent.addInput(crypto.randomBytes(32), 0);
		parent.addOutput(payment.output!, c.value);
		hexByTxid.set(parent.getId(), parent.toHex());
		cache.push({
			address: payment.address!,
			path,
			tx_hash: parent.getId(),
			tx_pos: 0,
			value: c.value,
			height: c.height ?? 100,
			publicKey: pubkey.toString('hex'),
			scriptHash: scriptHashOf(payment.output!)
		});
	});
	const changeKey = ECPair.fromPrivateKey(
		crypto.createHash('sha256').update('spent-input-change').digest(),
		{ network }
	);
	const change = bitcoin.payments.p2wpkh({
		pubkey: Buffer.from(changeKey.publicKey),
		network
	});
	const unspent = new Map<string, ICoin>(
		cache.map((coin): [string, ICoin] => [outpoint(coin), { ...coin }])
	);
	const spentBy = new Map<string, ICoin>();
	const chain = {
		unspent,
		reads: [] as string[][],
		failWith: undefined as string | undefined,
		confirm(tx: bitcoin.Transaction, height: number): void {
			for (const input of tx.ins) {
				const key = `${Buffer.from(input.hash).reverse().toString('hex')}:${
					input.index
				}`;
				const coin = unspent.get(key);
				if (coin) spentBy.set(key, coin);
				unspent.delete(key);
			}
			tx.outs.forEach((out, vout): void => {
				if (!out.script.equals(change.output!)) return;
				unspent.set(`${tx.getId()}:${vout}`, {
					address: change.address!,
					path: "m/84'/1'/0'/1/0",
					tx_hash: tx.getId(),
					tx_pos: vout,
					value: out.value,
					height,
					publicKey: Buffer.from(changeKey.publicKey).toString('hex'),
					scriptHash: scriptHashOf(out.script)
				});
			});
		},
		undo(tx: bitcoin.Transaction): void {
			tx.outs.forEach((_, vout): void => {
				unspent.delete(`${tx.getId()}:${vout}`);
			});
			for (const input of tx.ins) {
				const key = `${Buffer.from(input.hash).reverse().toString('hex')}:${
					input.index
				}`;
				const coin = spentBy.get(key);
				if (coin) unspent.set(key, coin);
			}
		}
	};
	const frozen = new Map<string, { freezeTag?: string }>();
	const scans = { issued: 0, applied: 0 };
	const wallet = {
		network: 'regtest',
		send: async (): Promise<IResultLike> => ok(''),
		listUtxos: (): ICoin[] => cache,
		utxoScans: (): typeof scans => scans,
		getPrivateKey: (path: string): string => wifByPath.get(path)!,
		getChangeAddress: async (): Promise<IResultLike> =>
			ok({ address: change.address! }),
		isUtxoFrozen: (txid: string, index: number): boolean =>
			frozen.has(`${txid}:${index}`),
		freezeUtxo: async (p: {
			txid: string;
			index: number;
			tag?: string;
		}): Promise<IResultLike> => {
			if (frozen.has(`${p.txid}:${p.index}`)) return ok('already frozen');
			frozen.set(`${p.txid}:${p.index}`, { freezeTag: p.tag });
			return ok('frozen');
		},
		unfreezeUtxo: async (p: {
			txid: string;
			index: number;
		}): Promise<IResultLike> => {
			frozen.delete(`${p.txid}:${p.index}`);
			return ok('unfrozen');
		},
		listFrozenUtxos: (): Array<{
			tx_hash: string;
			tx_pos: number;
			freezeTag?: string;
		}> =>
			[...frozen.entries()].map(
				([k, v]): {
					tx_hash: string;
					tx_pos: number;
					freezeTag?: string;
				} => ({
					tx_hash: k.split(':')[0],
					tx_pos: Number(k.split(':')[1]),
					...v
				})
			),
		electrum: {
			broadcastTransaction: async (): Promise<IResultLike> => ok(''),
			// The coin's parent stays retrievable whatever spent the coin.
			getTransactions: async (params: {
				txHashes: Array<{ tx_hash: string }>;
			}): Promise<IResultLike> =>
				ok({
					data: params.txHashes.map((t): unknown => ({
						data: { tx_hash: t.tx_hash },
						result: { txid: t.tx_hash, hex: hexByTxid.get(t.tx_hash) }
					}))
				}),
			// The server's view: blockchain.scripthash.listunspent, as
			// beignet's Electrum returns it.
			listUnspentAddressScriptHashes: async (params: {
				addresses: Record<string, { scriptHash: string }>;
				rejectFailedEntries?: boolean;
			}): Promise<IResultLike> => {
				// The client asks for each entry's scriptHash field
				// (key: 'scriptHash'); the record's keys only batch them.
				const asked = Object.values(params.addresses).map(
					(entry): string => entry.scriptHash
				);
				chain.reads.push(asked);
				// A reselection that never ends only awaits resolved reads, so
				// it would starve the timers and hang mocha: past any count of
				// passes these wallets need, the read is refused instead.
				if (chain.reads.length > 20)
					return fail('more unspent-list reads than any selection needs');
				// An entry the server did not answer is an Err only when the
				// caller asks for that; otherwise it is left out of the list,
				// as if the script held nothing. The Err carries the failed
				// entry as the client sent it (JSON.stringify of the batch
				// entry, whose data is the address record).
				if (chain.failWith)
					return params.rejectFailedEntries
						? fail(
								JSON.stringify({
									data: Object.values(params.addresses)[0],
									result: { message: chain.failWith }
								})
						  )
						: ok({ utxos: [], balance: 0 });
				const utxos = [...unspent.values()].filter((u): boolean =>
					asked.includes(u.scriptHash)
				);
				return ok({
					utxos,
					balance: utxos.reduce((s, u): number => s + u.value, 0)
				});
			}
		}
	};
	return {
		wallet,
		cache,
		scans,
		frozen,
		chain,
		changeScript: change.output!,
		changeAddress: change.address!,
		changeWif: changeKey.toWIF()
	};
}

/**
 * The child of a force close's commitment: it spends our anchor and the
 * wallet coin, and pays the change to a fresh wallet script.
 */
function anchorChild(coin: ICoin, changeScript: Buffer): bitcoin.Transaction {
	const child = new bitcoin.Transaction();
	child.version = 2;
	child.addInput(crypto.randomBytes(32), 0, 0xfffffffd);
	child.addInput(
		Buffer.from(coin.tx_hash, 'hex').reverse(),
		coin.tx_pos,
		0xfffffffd
	);
	child.addOutput(changeScript, coin.value - 5_000);
	return child;
}

function selected(
	inputs: Array<{ prevTx: Buffer; prevOutputIndex: number }>
): string[] {
	return inputs.map(
		(input): string =>
			`${bitcoin.Transaction.fromBuffer(input.prevTx).getId()}:${
				input.prevOutputIndex
			}`
	);
}

async function rejection(promise: Promise<unknown>): Promise<string> {
	try {
		await promise;
	} catch (error) {
		return (error as Error).message;
	}
	expect.fail('the selection should have been refused');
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

interface IManagerInternals {
	channels: Map<string, Channel>;
	channelPeers: Map<string, string>;
}

/** A NORMAL ordinary channel injected straight into the node's manager. */
function injectChannel(manager: ChannelManager): {
	channel: Channel;
	channelId: Buffer;
} {
	const chanSeed = crypto.randomBytes(32);
	const state = createOpenerState({
		temporaryChannelId: crypto.randomBytes(32),
		fundingSatoshis: 1_000_000n,
		pushMsat: 0n,
		localConfig: { ...DEFAULT_CHANNEL_CONFIG },
		localBasepoints: makeBasepoints(chanSeed),
		localPerCommitmentSeed: chanSeed
	});
	state.channelId = crypto.randomBytes(32);
	state.state = ChannelState.NORMAL;
	state.role = ChannelRole.OPENER;
	state.fundingTxid = crypto.randomBytes(32);
	state.fundingOutputIndex = 0;
	state.localBalanceMsat = 1_000_000_000n;
	state.remoteBalanceMsat = 0n;
	state.remoteBasepoints = makeBasepoints(crypto.randomBytes(32));
	const channel = new Channel(state);
	const internals = manager as unknown as IManagerInternals;
	const idHex = state.channelId.toString('hex');
	internals.channels.set(idHex, channel);
	internals.channelPeers.set(idHex, PEER);
	return { channel, channelId: state.channelId };
}

/** What the read proves: the server does not list the outpoint unspent. */
const NOT_LISTED = "no longer listed unspent by the wallet's server";

const tick = (ms = 30): Promise<void> =>
	new Promise((resolve): void => {
		setTimeout(resolve, ms);
	});

function makeNode(provider: WalletFundingProvider): LightningNode {
	const seed = crypto.createHash('sha256').update('spent-input').digest();
	return new LightningNode({
		nodePrivateKey: crypto
			.createHash('sha256')
			.update('spent-input-priv')
			.digest(),
		channelBasepoints: makeBasepoints(seed),
		perCommitmentSeed: seed,
		fundingPrivkey: crypto
			.createHash('sha256')
			.update(seed)
			.update(Buffer.from([0]))
			.digest(),
		network: Network.REGTEST,
		fundingProvider: provider
	});
}

/**
 * Coin 0 (500,000 sat, the largest, so the first a selection takes) was
 * spent by a confirmed anchor child; the wallet still lists it, and the
 * child's change is not listed yet.
 */
function spentFixture(others: number[]): {
	provider: WalletFundingProvider;
	w: ReturnType<typeof makeWallet>;
	spent: ICoin;
	child: bitcoin.Transaction;
} {
	const w = makeWallet([
		{ value: 500_000 },
		...others.map((value): { value: number } => ({ value }))
	]);
	const spent = w.cache[0];
	const child = anchorChild(spent, w.changeScript);
	w.chain.confirm(child, 120);
	const provider = new WalletFundingProvider(w.wallet as never);
	return { provider, w, spent, child };
}

describe('Splice-in and a coin a confirmed anchor child spent (issue #2246)', function () {
	this.timeout(30_000);

	describe('automatic selection', function () {
		it('leaves the spent coin out and funds the splice from the coins still unspent', async function () {
			const { provider, w, spent } = spentFixture([300_000]);
			const { inputs } = await provider.selectSpliceInputs(120_000n, 253);
			expect(selected(inputs)).to.deep.equal([outpoint(w.cache[1])]);
			expect(w.frozen.has(outpoint(spent)), 'spent coin not pledged').to.equal(
				false
			);
			expect(
				w.frozen.has(outpoint(w.cache[1])),
				'chosen coin pledged'
			).to.equal(true);
			expect(
				w.chain.reads.flat(),
				'the chain was asked about the coin the cache offered'
			).to.include(spent.scriptHash);
		});

		it('stops with the spent outpoint named when the coins left cannot pay, holding nothing', async function () {
			const { provider, w, spent } = spentFixture([20_000]);
			const message = await rejection(
				provider.selectSpliceInputs(120_000n, 253)
			);
			expect(message).to.match(
				/^insufficient wallet funds for splice-in: need \d+ sats \(amount \+ fee\), have 20000 sats/
			);
			expect(message).to.include(`; ${outpoint(spent)} ${NOT_LISTED}`);
			expect([...w.frozen.keys()], 'nothing pledged').to.deep.equal([]);
		});

		it('says every spendable coin is spent, not "need 0 sats", when none is left', async function () {
			const { provider, w, spent } = spentFixture([]);
			const message = await rejection(
				provider.selectSpliceInputs(120_000n, 253)
			);
			expect(message).to.equal(
				`insufficient wallet funds for splice-in: the wallet's spendable coins are all spent: ${outpoint(
					spent
				)} ${NOT_LISTED}`
			);
			expect(message).not.to.include('need 0');
			expect([...w.frozen.keys()], 'nothing pledged').to.deep.equal([]);
		});

		it('stops cleanly when the chain cannot be read, holding nothing', async function () {
			const { provider, w, spent } = spentFixture([300_000]);
			w.chain.failWith = 'server timed out';
			const message = await rejection(
				provider.selectSpliceInputs(120_000n, 253)
			);
			expect(message).to.match(
				/^failed to check splice-in inputs against the chain: /
			);
			expect(message).to.include('server timed out');
			// The failed entry rides in the error, which reaches node:error and
			// the logs: it names the script hash only, never the coin's
			// derivation path, address or public key.
			expect(message).to.include(spent.scriptHash);
			for (const secret of [spent.path, spent.address, spent.publicKey])
				expect(message).not.to.include(secret);
			expect([...w.frozen.keys()], 'nothing pledged').to.deep.equal([]);
		});

		it('judges no unconfirmed coin by its absence from the server list', async function () {
			// Servers list mempool outputs inconsistently, so the reading of
			// the remote input check (#311) holds: absence proves nothing.
			const w = makeWallet([{ value: 500_000, height: 0 }]);
			w.chain.unspent.clear();
			const provider = new WalletFundingProvider(w.wallet as never);
			const { inputs } = await provider.selectSpliceInputs(120_000n, 253);
			expect(selected(inputs)).to.deep.equal([outpoint(w.cache[0])]);
		});

		it('judges each coin of a reused script by its own outpoint, at whatever height the server lists it', async function () {
			// Coin 1 pays coin 0's script. The child spent coin 0 only, and
			// the server lists coin 1 at another height than the cache holds
			// (mined again after a reorg): it is unspent, and funds the splice.
			const w = makeWallet([
				{ value: 500_000 },
				{ value: 300_000, sameScriptAs: 0 }
			]);
			const [spent, sibling] = w.cache;
			expect(sibling.scriptHash).to.equal(spent.scriptHash);
			w.chain.confirm(anchorChild(spent, w.changeScript), 120);
			w.chain.unspent.get(outpoint(sibling))!.height = 101;
			const provider = new WalletFundingProvider(w.wallet as never);
			const { inputs } = await provider.selectSpliceInputs(120_000n, 253);
			expect(selected(inputs)).to.deep.equal([outpoint(sibling)]);
			expect(w.frozen.has(outpoint(spent)), 'spent coin not pledged').to.equal(
				false
			);
		});
	});

	describe('explicit outpoint selection', function () {
		it('names the spent outpoint and substitutes no other coin', async function () {
			for (const allowTopUp of [false, true]) {
				const { provider, w, spent } = spentFixture([300_000]);
				const message = await rejection(
					provider.selectSpliceInputs(120_000n, 253, {
						utxos: [{ txid: spent.tx_hash.toUpperCase(), vout: spent.tx_pos }],
						allowTopUp
					})
				);
				expect(message, `allowTopUp ${allowTopUp}`).to.include(outpoint(spent));
				expect(message, `allowTopUp ${allowTopUp}`).to.equal(
					`requested funding utxo not spendable: ${outpoint(
						spent
					)} ${NOT_LISTED}`
				);
				expect([...w.frozen.keys()], 'nothing pledged').to.deep.equal([]);
			}
		});

		it('names the spent outpoint among several and pledges none of them', async function () {
			const { provider, w, spent } = spentFixture([300_000]);
			const message = await rejection(
				provider.selectSpliceInputs(120_000n, 253, {
					utxos: [
						{ txid: w.cache[1].tx_hash, vout: 0 },
						{ txid: spent.tx_hash, vout: spent.tx_pos }
					]
				})
			);
			expect(message).to.equal(
				`requested funding utxo not spendable: ${outpoint(spent)} ${NOT_LISTED}`
			);
			expect(message).not.to.include(outpoint(w.cache[1]));
			expect([...w.frozen.keys()], 'nothing pledged').to.deep.equal([]);
		});

		it('tops a named coin up from the coins still unspent, past the spent one', async function () {
			const { provider, w, spent } = spentFixture([60_000, 200_000]);
			const { inputs } = await provider.selectSpliceInputs(120_000n, 253, {
				utxos: [{ txid: w.cache[1].tx_hash, vout: 0 }],
				allowTopUp: true
			});
			expect(selected(inputs)).to.deep.equal([
				outpoint(w.cache[1]),
				outpoint(w.cache[2])
			]);
			expect(w.frozen.has(outpoint(spent))).to.equal(false);
		});
	});

	describe('a spend undone (issue #1159)', function () {
		it('makes the coin selectable again once a reorg drops the child', async function () {
			const { provider, w, spent, child } = spentFixture([300_000]);
			const first = await provider.selectSpliceInputs(120_000n, 253);
			expect(selected(first.inputs)).to.deep.equal([outpoint(w.cache[1])]);
			await provider.releaseInputPledges([
				{ txid: w.cache[1].tx_hash, vout: 0 }
			]);
			w.chain.undo(child);
			const again = await provider.selectSpliceInputs(120_000n, 253);
			expect(selected(again.inputs)).to.deep.equal([outpoint(spent)]);
		});
	});

	describe('the node', function () {
		it('keeps the channel usable after a stopped splice and releases only that attempt', async function () {
			const w = makeWallet([
				{ value: 500_000 },
				{ value: 300_000 },
				{ value: 80_000 }
			]);
			const [spent, free, owed] = w.cache;
			w.chain.confirm(anchorChild(spent, w.changeScript), 120);
			const provider = new WalletFundingProvider(w.wallet as never);
			// Another obligation's reservation, which no splice may lift: a
			// signed transaction the node still has to broadcast spends `owed`.
			const obligation = new bitcoin.Transaction();
			obligation.version = 2;
			obligation.addInput(Buffer.from(owed.tx_hash, 'hex').reverse(), 0);
			obligation.addOutput(w.changeScript, 70_000);
			await provider.pledgeTransactionInputs(obligation.toHex());
			expect(w.frozen.has(outpoint(owed))).to.equal(true);

			const node = makeNode(provider);
			try {
				const errors: string[] = [];
				node.on('node:error', (e: { code: string; message: string }): number =>
					errors.push(`${e.code}: ${e.message}`)
				);
				const manager = node.getChannelManager();
				const outbound: MessageType[] = [];
				manager.on(
					'message:outbound',
					(_p: string, type: MessageType): number => outbound.push(type)
				);
				const { channel, channelId } = injectChannel(manager);

				// The caller names the spent coin: refused by name, before any
				// wire message, with nothing of this attempt left pledged.
				const named = node.spliceIn(channelId, 120_000n, 253, {
					utxos: [{ txid: spent.tx_hash, vout: spent.tx_pos }]
				});
				expect(named.ok).to.equal(true);
				await tick();
				expect(errors).to.have.length(1);
				expect(errors[0]).to.match(/^SPLICE_IN_FAILED: /);
				expect(errors[0]).to.include(outpoint(spent));
				expect(outbound, 'no stfu for a refused selection').not.to.include(
					MessageType.STFU
				);
				expect(channel.getState()).to.equal(ChannelState.NORMAL);
				expect(channel.spliceBusyReason()).to.equal(null);
				expect(w.frozen.has(outpoint(spent))).to.equal(false);
				expect(w.frozen.has(outpoint(free))).to.equal(false);
				expect(
					w.frozen.has(outpoint(owed)),
					'the obligation keeps its coin'
				).to.equal(true);

				// The same channel splices again at once, from the coin still
				// unspent and not owed.
				const auto = node.spliceIn(channelId, 120_000n, 253);
				expect(auto.ok, auto.error).to.equal(true);
				await tick();
				expect(errors, 'no second failure').to.have.length(1);
				expect(outbound).to.include(MessageType.STFU);
				expect(
					w.frozen.has(outpoint(free)),
					'the unspent coin funds it'
				).to.equal(true);
				expect(w.frozen.has(outpoint(spent))).to.equal(false);
				expect(w.frozen.has(outpoint(owed))).to.equal(true);
			} finally {
				node.destroy();
			}
		});
	});
});

describe('The other users of the cached coin list (issue #2257)', function () {
	this.timeout(30_000);

	type TSelection = ReturnType<WalletFundingProvider['selectSpliceInputs']>;

	describe('a fee bump', function () {
		const bump = (
			provider: WalletFundingProvider,
			opts?: Parameters<WalletFundingProvider['selectFeeBumpInputs']>[2]
		): ReturnType<WalletFundingProvider['selectFeeBumpInputs']> =>
			provider.selectFeeBumpInputs(2_000n, 2_500, opts);

		it('is built on a coin still unspent, not on the spent one', async function () {
			const { provider, w, spent } = spentFixture([300_000]);
			const { inputs } = await bump(provider);
			expect(selected(inputs)).to.deep.equal([outpoint(w.cache[1])]);
			expect([...w.frozen.keys()]).to.deep.equal([outpoint(w.cache[1])]);
			expect(w.chain.reads.flat()).to.include(spent.scriptHash);
		});

		it('goes ahead on the cached list when the server cannot be read', async function () {
			const { provider, w, spent } = spentFixture([300_000]);
			w.chain.failWith = 'server timed out';
			const { inputs } = await bump(provider);
			expect(w.chain.reads, 'the server was asked').to.have.length(1);
			expect(selected(inputs)).to.deep.equal([outpoint(spent)]);
		});

		it('waits out one failed read, not one for each bump in the queue', async function () {
			const { provider, w } = spentFixture([300_000, 80_000, 70_000]);
			const clock = sinon.useFakeTimers({ toFake: ['Date'] });
			try {
				w.chain.failWith = 'server timed out';
				const queued = await Promise.all([
					bump(provider),
					bump(provider),
					bump(provider)
				]);
				expect(w.chain.reads).to.have.length(1);
				expect(
					queued.flatMap(({ inputs }): string[] => selected(inputs))
				).to.deep.equal(w.cache.slice(0, 3).map(outpoint));

				// The check comes back, on a server that answers again.
				w.chain.failWith = undefined;
				clock.tick(60_000);
				await bump(provider);
				expect(w.chain.reads).to.have.length(2);
			} finally {
				clock.restore();
			}
		});

		it('leaves out a coin already known spent when the check fails or is skipped', async function () {
			const { provider, w } = spentFixture([300_000, 80_000]);
			await provider.checkFundingCoins();
			w.chain.failWith = 'server timed out';
			const failed = await bump(provider);
			expect(selected(failed.inputs)).to.deep.equal([outpoint(w.cache[1])]);

			w.chain.failWith = undefined;
			const skipped = await bump(provider);
			expect(w.chain.reads, 'the quote check and one bump').to.have.length(2);
			expect(selected(skipped.inputs)).to.deep.equal([outpoint(w.cache[2])]);
		});

		it('names the spent coin when no other can pay, holding nothing', async function () {
			const { provider, w, spent } = spentFixture([]);
			expect(await rejection(bump(provider))).to.equal(
				`insufficient wallet funds for fee-bump: the wallet's spendable coins are all spent: ${outpoint(
					spent
				)} ${NOT_LISTED}`
			);
			expect([...w.frozen.keys()]).to.deep.equal([]);
		});

		it('takes the coin a wallet refresh brings once the spent one is left out', async function () {
			const { provider, w, child } = spentFixture([]);
			let refreshes = 0;
			// A scan: the wallet lists what the server does, which is now the
			// change of the child that spent the coin.
			w.wallet.refreshWallet = async (): Promise<IResultLike> => {
				refreshes++;
				w.cache.splice(0, w.cache.length, ...w.chain.unspent.values());
				return ok('');
			};
			w.wallet.getPrivateKey = (): string => w.changeWif;
			(w.wallet.electrum as Record<string, unknown>).getTransactions =
				async (): Promise<IResultLike> =>
					ok({
						data: [{ result: { txid: child.getId(), hex: child.toHex() } }]
					});
			const { inputs } = await bump(provider, { confirmedOnly: true });
			expect(refreshes).to.equal(1);
			expect(selected(inputs)).to.deep.equal([`${child.getId()}:0`]);
		});
	});

	describe('a v2 open contribution', function () {
		const contributions: Array<
			[string, (provider: WalletFundingProvider) => TSelection]
		> = [
			[
				'v2 open contribution',
				(p): TSelection => p.selectDualFundingInputs(120_000n, 253, true)
			],
			[
				'v2 open contribution top-up',
				(p): TSelection => p.selectDualFundingInputs(120_000n, 253, true, true)
			]
		];
		for (const [purpose, contribute] of contributions) {
			it(`pledges only a coin still unspent (${purpose})`, async function () {
				const { provider, w } = spentFixture([300_000]);
				const { inputs } = await contribute(provider);
				expect(selected(inputs)).to.deep.equal([outpoint(w.cache[1])]);
				expect([...w.frozen.keys()]).to.deep.equal([outpoint(w.cache[1])]);
			});

			it(`stops when the server cannot be read, holding nothing (${purpose})`, async function () {
				const { provider, w } = spentFixture([300_000]);
				w.chain.failWith = 'server timed out';
				expect(await rejection(contribute(provider))).to.match(
					new RegExp(`^failed to check ${purpose} inputs against the chain: `)
				);
				expect([...w.frozen.keys()]).to.deep.equal([]);
			});
		}

		it('refuses a named spent coin by name', async function () {
			const { provider, w, spent } = spentFixture([300_000]);
			expect(
				await rejection(
					provider.selectDualFundingInputs(120_000n, 253, true, false, {
						utxos: [{ txid: spent.tx_hash, vout: spent.tx_pos }],
						allowTopUp: true
					})
				)
			).to.equal(
				`requested funding utxo not spendable: ${outpoint(spent)} ${NOT_LISTED}`
			);
			expect([...w.frozen.keys()]).to.deep.equal([]);
		});

		it('refuses a max open quoted with the spent coin, and funds the next one without it', async function () {
			const { provider, w, spent } = spentFixture([300_000, 80_000]);
			expect(provider.quoteDualFundingMax(253).spendableSats).to.equal(
				880_000n
			);
			expect(await rejection(provider.selectMaxDualFundingInputs())).to.include(
				`${outpoint(spent)} ${NOT_LISTED}`
			);
			expect([...w.frozen.keys()]).to.deep.equal([]);

			expect(provider.quoteDualFundingMax(253).spendableSats).to.equal(
				380_000n
			);
			const { inputs } = await provider.selectMaxDualFundingInputs();
			expect(selected(inputs)).to.deep.equal([
				outpoint(w.cache[1]),
				outpoint(w.cache[2])
			]);
		});
	});

	describe('a splice-in quote', function () {
		it('counts what the splice-in would take, once the server was asked', async function () {
			const { provider, w } = spentFixture([300_000, 80_000]);
			await provider.checkFundingCoins();
			const quote = provider.quoteSpliceIn(253);
			expect(quote.spendableSats).to.equal(380_000n);
			expect(quote.inputCount).to.equal(2);
			// The quoted maximum is one the selection funds.
			const { inputs } = await provider.selectSpliceInputs(
				quote.maxAmountSats,
				253
			);
			expect(selected(inputs)).to.deep.equal([
				outpoint(w.cache[1]),
				outpoint(w.cache[2])
			]);
		});

		it('leaves out a coin that a selection found spent, with no read of its own', async function () {
			const { provider, w } = spentFixture([300_000, 80_000]);
			await provider.selectFeeBumpInputs(2_000n, 2_500);
			const reads = w.chain.reads.length;
			// 300,000 is pledged to the bump and 500,000 is spent.
			expect(provider.quoteSpliceIn(253).spendableSats).to.equal(80_000n);
			expect(w.chain.reads).to.have.length(reads);
		});

		it('counts the coin again once a reorg undoes the spend', async function () {
			const { provider, w, child } = spentFixture([300_000]);
			await provider.checkFundingCoins();
			expect(provider.quoteSpliceIn(253).spendableSats).to.equal(300_000n);
			w.chain.undo(child);
			await provider.checkFundingCoins();
			expect(provider.quoteSpliceIn(253).spendableSats).to.equal(800_000n);
		});

		it('counts the coin again once a scan lists it, with no read of its own', async function () {
			const { provider, w } = spentFixture([]);
			await provider.checkFundingCoins();
			expect(provider.quoteDualFundingMax(253).spendableSats).to.equal(0n);
			// A scan issued after the check lists the coin.
			w.scans.issued++;
			w.scans.applied++;
			expect(provider.quoteDualFundingMax(253).spendableSats).to.equal(
				500_000n
			);
			expect(provider.quoteSpliceIn(253).spendableSats).to.equal(500_000n);
		});

		it('stands on the last answer when the server cannot be read', async function () {
			const { provider, w } = spentFixture([300_000]);
			w.chain.failWith = 'server timed out';
			await provider.checkFundingCoins();
			expect(provider.quoteSpliceIn(253).spendableSats).to.equal(800_000n);
			w.chain.failWith = undefined;
			await provider.checkFundingCoins();
			w.chain.failWith = 'server timed out';
			await provider.checkFundingCoins();
			expect(provider.quoteSpliceIn(253).spendableSats).to.equal(300_000n);
		});

		it('does not make a disconnected client dial a server', async function () {
			const { provider, w } = spentFixture([300_000]);
			(w.wallet.electrum as Record<string, unknown>).connectedToElectrum =
				false;
			await provider.checkFundingCoins();
			expect(w.chain.reads).to.deep.equal([]);
			expect(provider.quoteSpliceIn(253).spendableSats).to.equal(800_000n);
		});

		it('reaches the node: spliceQuote after checkFundingCoins', async function () {
			const { provider } = spentFixture([300_000]);
			const node = makeNode(provider);
			try {
				const { channelId } = injectChannel(node.getChannelManager());
				await node.checkFundingCoins();
				const quote = node.spliceQuote(channelId, 'in', 253);
				expect(quote.spendableSats).to.equal(300_000);
				expect(quote.inputCount).to.equal(1);
			} finally {
				node.destroy();
			}
		});
	});

	describe('a scan of the real wallet issued before the check', function () {
		let wallet: Wallet;
		afterEach(async function () {
			sinon.restore();
			await wallet?.stop();
		});

		for (const lands of ['while the check is out', 'after the check']) {
			it(`does not bring a spent coin back when it lands ${lands}`, async function () {
				const created = await Wallet.create({
					mnemonic: `${'abandon '.repeat(11)}about`,
					name: 'spentscan',
					network: EAvailableNetworks.regtest,
					storage: createMemoryStorage(),
					// Unreachable: the test answers for the server.
					electrumOptions: {
						net,
						tls,
						servers: {
							host: '127.0.0.1',
							ssl: 65529,
							tcp: 65529,
							protocol: EProtocol.tcp
						}
					}
				});
				if (created.isErr()) throw created.error;
				wallet = created.value;
				// The offline refresh fails but derives the first addresses.
				await wallet.refreshWallet({});
				await wallet.updateData({
					header: { ...wallet.data.header, height: 1_000 }
				});
				const { address, index, path, scriptHash, publicKey } =
					wallet.data.addressIndex[EAddressType.p2wpkh];
				const parents = new Map<string, string>();
				const coins = [500_000, 300_000, 80_000].map((value): IUtxo => {
					const parent = new bitcoin.Transaction();
					parent.addInput(crypto.randomBytes(32), 0);
					parent.addOutput(
						bitcoin.address.toOutputScript(address, network),
						value
					);
					const tx_hash = parent.getId();
					parents.set(tx_hash, parent.toHex());
					return {
						...{ address, index, path, scriptHash, publicKey },
						...{ tx_hash, tx_pos: 0, value, height: 100 }
					};
				});
				const list = (utxos: IUtxo[]): Result<IGetUtxosResponse> =>
					walletOk({
						utxos: utxos.map((u): IUtxo => ({ ...u })),
						balance: utxos.reduce((sum, u): number => sum + u.value, 0)
					});

				const { electrum } = wallet;
				electrum.connectedToElectrum = true;
				sinon
					.stub(wallet, 'checkElectrumConnection')
					.resolves(walletOk('connected'));
				sinon.stub(electrum, 'getTransactions').callsFake((async (params: {
					txHashes: Array<{ tx_hash: string }>;
				}) =>
					walletOk({
						data: params.txHashes.map(({ tx_hash }) => ({
							result: { txid: tx_hash, hex: parents.get(tx_hash) }
						}))
					})) as unknown as typeof electrum.getTransactions);
				const scans = sinon.stub(electrum, 'getUtxos').resolves(list(coins));
				const checks = sinon.stub(electrum, 'listUnspentAddressScriptHashes');
				await wallet.refreshUtxos({});
				const provider = new WalletFundingProvider(wallet);
				const spendable = (): bigint =>
					provider.quoteSpliceIn(253).spendableSats;
				expect(spendable()).to.equal(880_000n);

				// The scan reads the server before the spend, the check after it.
				let landScan!: () => void;
				scans.returns(
					new Promise((resolve): void => {
						landScan = (): void => resolve(list(coins));
					})
				);
				let answerCheck!: () => void;
				checks.returns(
					new Promise((resolve): void => {
						answerCheck = (): void => resolve(list(coins.slice(1)));
					})
				);
				const scan = wallet.refreshUtxos({});
				const check = provider.checkFundingCoins();
				await tick();
				if (lands === 'while the check is out') {
					landScan();
					await scan;
					answerCheck();
					await check;
				} else {
					answerCheck();
					await check;
					landScan();
					await scan;
				}
				expect(wallet.listUtxos()).to.have.length(3);
				expect(spendable()).to.equal(380_000n);

				// The first bump's own read fails, the second skips its read.
				checks.reset();
				checks.resolves(walletErr('server timed out'));
				const bumps = [
					await provider.selectFeeBumpInputs(2_000n, 2_500),
					await provider.selectFeeBumpInputs(2_000n, 2_500)
				];
				expect(checks.callCount).to.equal(1);
				expect(
					bumps.flatMap(({ inputs }): string[] => selected(inputs))
				).to.deep.equal(coins.slice(1).map(outpoint));

				// A scan issued after the check is believed.
				scans.resolves(list(coins));
				await wallet.refreshUtxos({});
				expect(spendable()).to.equal(500_000n);
			});
		}
	});
});
