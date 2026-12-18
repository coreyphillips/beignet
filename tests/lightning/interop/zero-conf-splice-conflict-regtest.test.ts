/**
 * Issue #2248 on a real chain: a zero-conf splice both nodes adopted at
 * tx_signatures, then made unminable by a higher-fee spend of its coin that
 * replaces it in the mempool and is mined. The modes:
 *
 * - `hold`: at one confirmation both nodes soft hold the channel (no new
 *   HTLC either way, nothing else refused); at six they hold it fully, list
 *   it with `fundingConflict`, count its balance apart, refuse an add, a
 *   force close, a cooperative close and a splice with their texts, and send
 *   the splice no more for the next three blocks.
 * - `cold`: alice is stopped after the adoption and the conflict is mined six
 *   deep while she is down; on start she sends no channel_reestablish before
 *   the first read of the coin, and holds with her commitment number still
 *   the adoption's.
 * - `restart`: alice holds, restarts, reconnects, and holds still; bob is
 *   warned once on that connection, with the reason.
 * - `reorg`: the conflict's block is invalidated (the conflict goes back to
 *   the mempool, which keeps the hold), and a block holding the splice
 *   instead lifts it; both nodes then pay.
 * - `exit`: an HTLC each way across the splice, and bob's fulfil of alice's
 *   taken during the hold; alice's force close publishes her commitment on
 *   the earlier funding at the adoption's number, which confirms, and her
 *   to_local and both HTLC outputs are spent.
 * - `revoked`: one payment after the adoption moves alice past that
 *   number; held, her force close is refused with its reason.
 * - `import`: `exit`'s staging on a row of alice's adopted before the
 *   earlier funding's record was kept (its `previous` deleted); held, her
 *   exit is shut until she imports bob's export of his signature over her
 *   commitment there, taken before he settles her payment (one taken after
 *   it is refused); her force close then publishes on the earlier funding,
 *   which confirms, and every output is spent.
 *
 * Two in-process beignet nodes with anchors and option_zeroconf, bob trusting
 * alice, read bitcoind straight (txindex, polled). Needs the docker regtest
 * stack of tests/lightning/interop (bitcoind on 43782); skipped when bitcoind
 * is unreachable. Parts b1 (detection, the record), b2 (the soft hold,
 * the refusals, the warning), c (the exit on the earlier funding) and d (the
 * import of the peer's earlier signature).
 */
import { expect } from 'chai';
import crypto from 'crypto';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';
import * as bitcoin from 'bitcoinjs-lib';
import * as ecc from '@bitcoinerlab/secp256k1';
import {
	IChainBackend,
	computeScriptHash
} from '../../../src/lightning/chain/chain-watcher';
import type { ISpliceWalletInput } from '../../../src/lightning/channel/channel';
import type { IEarlierSignatureExport } from '../../../src/lightning/channel/earlier-signature';
import {
	ChannelState,
	REGTEST_CHAIN_HASH,
	isAnchorChannel
} from '../../../src/lightning/channel/types';
import { Feature, FeatureFlags } from '../../../src/lightning/features/flags';
import { Network } from '../../../src/lightning/invoice/types';
import {
	deriveLightningKeysFromMnemonic,
	LnCoinType
} from '../../../src/lightning/keys/wallet-keys';
import { LightningNode } from '../../../src/lightning/node/lightning-node';
import type { ILightningError } from '../../../src/lightning/node/types';
import { SqliteStorage } from '../../../src/lightning/storage/sqlite-storage';
import {
	BitcoindFundingProvider,
	TEST_MNEMONIC,
	bitcoinRpc,
	ensureBitcoindFunds,
	mineBlocks,
	sleep
} from './shared-helpers';
import { writableState } from '../helpers/writable-state';

bitcoin.initEccLib(ecc);
const NETWORK = bitcoin.networks.regtest;

async function bitcoindUp(): Promise<boolean> {
	try {
		await bitcoinRpc('getblockchaininfo');
		return true;
	} catch {
		return false;
	}
}

async function waitFor(
	probe: () => boolean,
	what: string,
	timeoutMs = 60_000
): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!probe()) {
		if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
		await sleep(100);
	}
}

async function freePort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const server = net.createServer();
		server.on('error', reject);
		server.listen(0, '127.0.0.1', () => {
			const port = (server.address() as net.AddressInfo).port;
			server.close(() => resolve(port));
		});
	});
}

interface IRpcTx {
	txid: string;
	hex?: string;
	vin: Array<{
		txid?: string;
		coinbase?: string;
		prevout?: { scriptPubKey: { hex: string } };
	}>;
	vout: Array<{ scriptPubKey: { hex: string } }>;
}

/**
 * A chain backend read straight from bitcoind and polled, with what the
 * watcher needs of an Electrum server: each script's history, funding and
 * spending transactions alike, mempool entries at height 0, and a tip that
 * follows a reorg (invalidateblock) back down. Prevout scripts come from
 * getblock verbosity 3 and getrawtransaction verbosity 2 (Core 25+).
 */
class RegtestChainBackend implements IChainBackend {
	private headerCbs: Array<(height: number) => void> = [];
	private confirmed = new Map<string, Map<string, number>>();
	private byHeight = new Map<number, { hash: string; entries: string[][] }>();
	private scanned: number;
	private reportedTip = '';
	private syncChain: Promise<void> = Promise.resolve();
	private timer: ReturnType<typeof setInterval> | null = null;
	private mempoolTxs = new Map<string, IRpcTx>();
	/** Every broadcast, as hex, accepted or not. */
	broadcasts: string[] = [];
	/** Script hashes read, in order, beside a caller's sequence log. */
	constructor(
		fromHeight: number,
		private readonly sequence?: string[]
	) {
		this.scanned = fromHeight - 1;
	}

	private sync(): Promise<void> {
		this.syncChain = this.syncChain.then(
			() => this.scan(),
			() => this.scan()
		);
		return this.syncChain;
	}

	private index(tx: IRpcTx): string[] {
		const hashes = new Set<string>();
		for (const out of tx.vout) {
			hashes.add(computeScriptHash(Buffer.from(out.scriptPubKey.hex, 'hex')));
		}
		for (const input of tx.vin) {
			const hex = input.prevout?.scriptPubKey.hex;
			if (hex) hashes.add(computeScriptHash(Buffer.from(hex, 'hex')));
		}
		return [...hashes];
	}

	private async scan(): Promise<void> {
		const tip = (await bitcoinRpc('getblockcount')) as number;
		// Roll back past any block a reorg replaced.
		for (let h = Math.min(this.scanned, tip + 1); h > 0; h--) {
			const known = this.byHeight.get(h);
			if (!known) break;
			const hash =
				h <= tip ? ((await bitcoinRpc('getblockhash', [h])) as string) : '';
			if (hash === known.hash) break;
			for (const [sh, txid] of known.entries) {
				this.confirmed.get(sh)?.delete(txid);
			}
			this.byHeight.delete(h);
			this.scanned = h - 1;
		}
		for (let h = this.scanned + 1; h <= tip; h++) {
			const hash = (await bitcoinRpc('getblockhash', [h])) as string;
			const block = (await bitcoinRpc('getblock', [hash, 3])) as {
				tx: IRpcTx[];
			};
			const entries: string[][] = [];
			for (const tx of block.tx) {
				for (const sh of this.index(tx)) {
					const map = this.confirmed.get(sh) ?? new Map<string, number>();
					map.set(tx.txid, h);
					this.confirmed.set(sh, map);
					entries.push([sh, tx.txid]);
				}
			}
			this.byHeight.set(h, { hash, entries });
			this.scanned = h;
		}
	}

	private async poll(): Promise<void> {
		await this.sync();
		const top = this.byHeight.get(this.scanned)?.hash ?? '';
		if (top !== this.reportedTip) {
			this.reportedTip = top;
			for (const cb of this.headerCbs) cb(this.scanned);
		}
	}

	stop(): void {
		if (this.timer) clearInterval(this.timer);
		this.timer = null;
	}

	async subscribeToHeaders(cb: (height: number) => void): Promise<void> {
		this.headerCbs.push(cb);
		await this.sync();
		this.reportedTip = this.byHeight.get(this.scanned)?.hash ?? '';
		cb(this.scanned);
		this.timer ??= setInterval(() => {
			this.poll().catch(() => {
				/* transient RPC error, retried next tick */
			});
		}, 250);
	}

	async subscribeToScriptHash(): Promise<void> {}

	async getScriptHashHistory(
		sh: string
	): Promise<Array<{ txid: string; height: number }>> {
		await this.sync();
		this.sequence?.push(`history:${sh}`);
		const out = [...(this.confirmed.get(sh) ?? new Map())].map(
			([txid, height]) => ({ txid, height })
		);
		const mempool = (await bitcoinRpc('getrawmempool')) as string[];
		for (const txid of mempool) {
			let tx = this.mempoolTxs.get(txid);
			if (!tx) {
				tx = (await bitcoinRpc('getrawtransaction', [txid, 2])) as IRpcTx;
				this.mempoolTxs.set(txid, tx);
			}
			if (this.index(tx).includes(sh) && !out.some((e) => e.txid === txid)) {
				out.push({ txid, height: 0 });
			}
		}
		return out.sort((a, b) => (a.height || Infinity) - (b.height || Infinity));
	}

	async getTransaction(txid: string): Promise<Buffer> {
		return Buffer.from(
			(await bitcoinRpc('getrawtransaction', [txid])) as string,
			'hex'
		);
	}

	async broadcastTransaction(hex: string): Promise<string> {
		this.broadcasts.push(hex);
		return (await bitcoinRpc('sendrawtransaction', [hex])) as string;
	}
}

/** A P2WPKH coin whose key the test holds, confirmed. */
async function fundCoin(
	tag: string,
	valueSat: number
): Promise<{
	input: ISpliceWalletInput;
	txid: string;
	vout: number;
	conflict: () => string;
}> {
	const priv = crypto.createHash('sha256').update(tag).digest();
	const pub = Buffer.from(ecc.pointFromScalar(priv, true)!);
	const payment = bitcoin.payments.p2wpkh({ pubkey: pub, network: NETWORK });
	const scriptCode = bitcoin.payments.p2pkh({ pubkey: pub }).output!;
	const txid = (await bitcoinRpc('sendtoaddress', [
		payment.address!,
		valueSat / 1e8
	])) as string;
	await mineBlocks(1);
	const prevTx = bitcoin.Transaction.fromHex(
		(await bitcoinRpc('getrawtransaction', [txid])) as string
	);
	const vout = prevTx.outs.findIndex((o) =>
		Buffer.from(o.script).equals(payment.output!)
	);
	const sign = (tx: bitcoin.Transaction, inputIndex: number): Buffer[] => {
		const sighash = tx.hashForWitnessV0(
			inputIndex,
			scriptCode,
			valueSat,
			bitcoin.Transaction.SIGHASH_ALL
		);
		return [
			bitcoin.script.signature.encode(
				Buffer.from(ecc.sign(sighash, priv)),
				bitcoin.Transaction.SIGHASH_ALL
			),
			pub
		];
	};
	return {
		txid,
		vout,
		input: {
			prevTx: prevTx.toBuffer(),
			prevOutputIndex: vout,
			value: BigInt(valueSat),
			sequence: 0xfffffffd,
			confirmed: true,
			signWitness: (tx: bitcoin.Transaction, inputIndex: number) =>
				sign(tx, inputIndex)
		},
		// A higher-fee spend of the same coin to a fresh key: it replaces the
		// splice in the mempool (Core 28+ replaces by default).
		conflict: (): string => {
			const tx = new bitcoin.Transaction();
			tx.version = 2;
			tx.addInput(Buffer.from(txid, 'hex').reverse(), vout, 0xfffffffd);
			tx.addOutput(
				bitcoin.payments.p2wpkh({
					pubkey: Buffer.from(
						ecc.pointFromScalar(crypto.randomBytes(32), true)!
					),
					network: NETWORK
				}).output!,
				valueSat - 20_000
			);
			tx.setWitness(0, sign(tx, 0));
			return tx.toHex();
		}
	};
}

interface INode {
	node: LightningNode;
	backend: RegtestChainBackend;
	storage: SqliteStorage;
	errors: ILightningError[];
}

describe('Regtest: an adopted zero-conf splice that can never confirm (issue #2248, b1, b2, c and d)', function () {
	this.timeout(300_000);
	let skip = false;
	let dir: string;
	let running: INode[] = [];
	const provider = new BitcoindFundingProvider();

	before(async function () {
		this.timeout(60_000);
		skip = !(await bitcoindUp());
		if (!skip) await ensureBitcoindFunds(5);
	});

	beforeEach(function () {
		if (skip) this.skip();
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zero-conf-splice-conflict-'));
		running = [];
	});

	afterEach(() => {
		for (const n of running) {
			n.node.destroy();
			n.backend.stop();
			try {
				n.storage.close();
			} catch {
				/* already closed */
			}
		}
		if (dir) fs.rmSync(dir, { recursive: true, force: true });
	});

	async function start(
		tag: string,
		name: 'alice' | 'bob',
		sequence?: string[]
	): Promise<INode> {
		const storage = new SqliteStorage(path.join(dir, `${name}.sqlite`));
		storage.open();
		const keys = deriveLightningKeysFromMnemonic(
			TEST_MNEMONIC,
			`${tag}-${name}`,
			LnCoinType.REGTEST
		);
		const features = LightningNode.defaultFeatures();
		// A v1 open: the funding provider builds and broadcasts it.
		features.clearBit(Feature.DUAL_FUND);
		features.clearBit(Feature.DUAL_FUND + 1);
		const backend = new RegtestChainBackend(
			((await bitcoinRpc('getblockcount')) as number) - 20,
			sequence
		);
		const node = new LightningNode({
			...keys,
			network: Network.REGTEST,
			enableNetworking: true,
			localFeatures: FeatureFlags.fromBuffer(features.toBuffer()),
			chainHashes: [REGTEST_CHAIN_HASH],
			preferAnchors: true,
			fundingProvider: provider,
			chainBackend: backend,
			storage
		});
		const errors: ILightningError[] = [];
		node.on('node:error', (e) => {
			errors.push(e);
			console.log(`    ${name}: ${e.code}: ${e.message}`);
		});
		const n = { node, backend, storage, errors };
		running.push(n);
		return n;
	}

	async function stop(n: INode): Promise<void> {
		n.node.destroy();
		n.backend.stop();
		n.storage.close();
		running = running.filter((r) => r !== n);
		await sleep(200);
	}

	/** Mine one block at a time, letting both nodes see each. */
	async function mine(count: number): Promise<void> {
		for (let i = 0; i < count; i++) {
			await mineBlocks(1);
			await sleep(700);
		}
	}

	interface IStaged {
		alice: INode;
		bob: INode;
		port: number;
		channelId: Buffer;
		spliceTxid: string;
		spliceHex: string;
		/** Alice's commitment number at the adoption. */
		adoptedAt: bigint;
		conflictHex: string;
		/** The coin's script hash, the one the first read must ask about. */
		coinScriptHash: string;
	}

	/**
	 * Open, splice in a coin the test holds, and wait for both to adopt.
	 * `beforeSplice` runs on the open channel, before the splice starts.
	 */
	async function stage(
		tag: string,
		beforeSplice?: (
			alice: INode,
			bob: INode,
			channelId: Buffer
		) => Promise<void>
	): Promise<IStaged> {
		const alice = await start(tag, 'alice');
		const bob = await start(tag, 'bob');
		const port = await freePort();
		await bob.node.listen(port);
		bob.node.addTrustedPeer(alice.node.getNodeId());
		alice.node.addTrustedPeer(bob.node.getNodeId());
		await alice.node.connectPeer(bob.node.getNodeId(), '127.0.0.1', port);
		await waitFor(
			() => alice.node.peerFundingInfo(bob.node.getNodeId()).peerKnown,
			'peer init'
		);
		const opened = alice.node.openZeroConfChannel(
			bob.node.getNodeId(),
			1_000_000n
		);
		await waitFor(
			() => opened.getState() === ChannelState.NORMAL,
			'zero-conf channel ready'
		);
		const channelId = opened.getChannelId()!;
		const type = opened.getFullState().channelType;
		expect(isAnchorChannel(type), 'anchors').to.equal(true);
		const flags = FeatureFlags.fromBuffer(type!);
		expect(flags.hasFeature(Feature.ZERO_CONF), 'option_zeroconf').to.equal(
			true
		);
		expect(flags.hasFeature(Feature.STATIC_REMOTE_KEY)).to.equal(true);
		await mine(1);
		if (beforeSplice) await beforeSplice(alice, bob, channelId);

		const coin = await fundCoin(`${tag}-coin`, 120_000);
		await sleep(1000);
		const changeScript = bitcoin.payments.p2wpkh({
			pubkey: Buffer.from(ecc.pointFromScalar(crypto.randomBytes(32), true)!),
			network: NETWORK
		}).output!;
		const started = alice.node.spliceInWithInputs(
			channelId,
			100_000n,
			[coin.input],
			changeScript,
			1000
		);
		expect(started.ok, started.error ?? '').to.equal(true);
		// Both adopt at tx_signatures: the splice is each one's funding and
		// still owed to the chain.
		const adopted = (n: INode): string | undefined => {
			const s = n.node
				.getChannelManager()
				.getChannel(channelId)
				?.getFullState();
			const entry = s?.unconfirmedSpliceTxs?.[0];
			if (!entry || !s?.fundingTxid?.equals(entry.txid)) return undefined;
			return entry.txHex;
		};
		await waitFor(() => !!adopted(alice) && !!adopted(bob), 'both adopt');
		const spliceHex = adopted(alice)!;
		const spliceTxid = bitcoin.Transaction.fromHex(spliceHex).getId();
		const state = alice.node
			.getChannelManager()
			.getChannel(channelId)!
			.getFullState();
		const kept = state.unconfirmedSpliceTxs![0].previous;
		expect(kept, 'the earlier commitment kept (2248a)').to.not.equal(undefined);
		expect(kept!.localCommitmentNumber).to.equal(state.localCommitmentNumber);
		return {
			alice,
			bob,
			port,
			channelId,
			spliceTxid,
			spliceHex,
			adoptedAt: state.localCommitmentNumber,
			conflictHex: coin.conflict(),
			coinScriptHash: computeScriptHash(
				Buffer.from(
					bitcoin.Transaction.fromBuffer(coin.input.prevTx).outs[coin.vout]
						.script
				)
			)
		};
	}

	const held = (n: INode, channelId: Buffer): boolean =>
		n.node.getChannelManager().getChannel(channelId)?.fundingConflict() != null;

	const sent = (n: INode, hex: string): number =>
		n.backend.broadcasts.filter((b) => b === hex).length;

	/** Submit the conflict and mine it `depth` deep (six by default). */
	async function conflict(s: IStaged, depth = 6): Promise<string> {
		const txid = (await bitcoinRpc('sendrawtransaction', [
			s.conflictHex
		])) as string;
		await mine(depth);
		return txid;
	}

	/** Section 3's core text C, from the hold a node recorded. */
	function core(n: INode, s: IStaged): string {
		const recorded = n.node
			.getChannelManager()
			.getChannel(s.channelId)!
			.fundingConflict()!;
		return (
			`the funding transaction ${s.spliceTxid} can never confirm: its input ` +
			`${recorded.conflict.inputIndex} was spent by ${recorded.conflict.txid} at ` +
			`height ${recorded.conflict.height}`
		);
	}

	/** An add of ours over the channel, straight to the channel manager. */
	function addOf(n: INode, s: IStaged): { ok: boolean; error?: string } {
		return n.node
			.getChannelManager()
			.addHtlc(
				s.channelId,
				1_000_000n,
				crypto.createHash('sha256').update(crypto.randomBytes(32)).digest(),
				n.node.getCurrentBlockHeight() + 200,
				crypto.randomBytes(1366)
			);
	}

	const destination = (): Buffer =>
		bitcoin.payments.p2wpkh({
			pubkey: Buffer.from(ecc.pointFromScalar(crypto.randomBytes(32), true)!),
			network: NETWORK
		}).output!;

	it('hold: soft at one confirmation, full at six: both list it, count it apart, refuse with their texts, and send the splice no more', async () => {
		const s = await stage(`zcsc-hold-${Date.now()}`);
		const conflictTxid = await conflict(s, 1);
		// The soft hold: no new HTLC either way, nothing else refused.
		for (const n of [s.alice, s.bob]) {
			await waitFor(
				() =>
					n.node
						.getChannelManager()
						.getChannel(s.channelId)
						?.fundingConflictSeen() != null,
				'the soft hold'
			);
			expect(held(n, s.channelId), 'not the full hold yet').to.equal(false);
			const info = n.node
				.listChannels()
				.find((c) => c.channelId.equals(s.channelId))!;
			expect(info.htlcUsable).to.equal(false);
			expect(info.spendableOutboundMsat).to.equal(0n);
			expect(info.fundingConflict).to.equal(undefined);
		}
		const softAdd = addOf(s.alice, s);
		expect(softAdd.ok).to.equal(false);
		expect(softAdd.error).to.match(
			new RegExp(
				`^Cannot add HTLC: a competing spend of the channel's funding transaction ${s.spliceTxid} is confirmed at depth [1-5]$`
			)
		);
		await mine(5);
		for (const n of [s.alice, s.bob]) {
			await waitFor(() => held(n, s.channelId), 'the full hold');
			const info = n.node
				.listChannels()
				.find((c) => c.channelId.equals(s.channelId))!;
			// Neither moved past the adoption's number: each can close on the
			// earlier funding (part c; the close itself is `exit`'s).
			expect(info.fundingConflict).to.include({
				spliceTxid: s.spliceTxid,
				conflictTxid,
				exit: 'earlier-funding-close'
			});
			expect(info.htlcUsable).to.equal(false);
			expect(info.spendableOutboundMsat).to.equal(0n);
			expect(n.node.getBalance().conflictedBalanceMsat).to.be.a('bigint');
			expect(
				n.errors.filter((e) => e.code === 'SPLICE_FUNDING_CONFLICT')
			).to.have.length(1);
		}
		// The full hold's refusals, each with its text.
		const C = core(s.alice, s);
		const add = addOf(s.alice, s);
		expect(add.error).to.equal(
			`Cannot add HTLC: ${C}, so the channel signs no new commitments`
		);
		expect(
			s.alice.node.closeChannel(s.channelId, destination()).error
		).to.equal(
			`Cannot close cooperatively: ${C}, so no close of it can be mined`
		);
		const splice = s.alice.node.spliceOut(s.channelId, 20_000n);
		expect(splice.ok).to.equal(false);
		expect(splice.error).to.equal(`Cannot splice: ${C}`);
		const before = [sent(s.alice, s.spliceHex), sent(s.bob, s.spliceHex)];
		await mine(3);
		expect([
			sent(s.alice, s.spliceHex),
			sent(s.bob, s.spliceHex)
		]).to.deep.equal(before);
		expect(held(s.alice, s.channelId)).to.equal(true);
		for (const n of [s.alice, s.bob]) {
			expect(
				n.node.getChannelManager().getChannel(s.channelId)!.getState()
			).to.equal(ChannelState.NORMAL);
		}
	});

	it('cold: mined while alice is down; she reads the coin before her channel_reestablish and holds at the adoption number', async () => {
		const tag = `zcsc-cold-${Date.now()}`;
		const s = await stage(tag);
		await stop(s.alice);
		await conflict(s);
		const sequence: string[] = [];
		const alice = await start(tag, 'alice', sequence);
		const cm = alice.node.getChannelManager() as unknown as {
			sendReestablish(peer: string, channel: unknown): void;
		};
		const send = cm.sendReestablish.bind(cm);
		cm.sendReestablish = (peer, channel): void => {
			sequence.push('reestablish');
			send(peer, channel);
		};
		await alice.node.connectPeer(s.bob.node.getNodeId(), '127.0.0.1', s.port);
		await waitFor(() => held(alice, s.channelId), 'the hold after the start');
		await waitFor(() => sequence.includes('reestablish'), 'the reestablish');
		// The coin's own read, not the first history read of any script (the
		// funding watch reads its own).
		const coinRead = sequence.indexOf(`history:${s.coinScriptHash}`);
		expect(coinRead, 'the coin read').to.be.greaterThan(-1);
		expect(coinRead).to.be.lessThan(sequence.indexOf('reestablish'));
		const state = alice.node
			.getChannelManager()
			.getChannel(s.channelId)!
			.getFullState();
		expect(state.localCommitmentNumber).to.equal(s.adoptedAt);
		// The row did not hold it yet, so the startup's retry may have sent it
		// once before the first read answered (retried as before, #756); once
		// held, nothing more goes out.
		const afterHold = sent(alice, s.spliceHex);
		expect(afterHold).to.be.at.most(1);
		await mine(2);
		expect(sent(alice, s.spliceHex)).to.equal(afterHold);
	});

	it('restart: held across the restart and the reconnect', async () => {
		const tag = `zcsc-restart-${Date.now()}`;
		const s = await stage(tag);
		await conflict(s);
		await waitFor(() => held(s.alice, s.channelId), 'the full hold');
		await stop(s.alice);
		const alice = await start(tag, 'alice');
		expect(held(alice, s.channelId), 'from the row').to.equal(true);
		const warning = `${core(
			alice,
			s
		)}; this node signs no new commitments on this channel`;
		const warnings: string[] = [];
		s.bob.node.on('peer:warning', (w) => {
			if (
				w.pubkey === alice.node.getNodeId() &&
				w.channelId?.equals(s.channelId)
			)
				warnings.push(w.text);
		});
		await alice.node.connectPeer(s.bob.node.getNodeId(), '127.0.0.1', s.port);
		await waitFor(
			() =>
				alice.node.getChannelManager().getChannel(s.channelId)?.getState() ===
				ChannelState.NORMAL,
			'reestablished'
		);
		expect(held(alice, s.channelId)).to.equal(true);
		await waitFor(() => warnings.includes(warning), 'the warning');
		await mine(2);
		expect(held(alice, s.channelId)).to.equal(true);
		expect(sent(alice, s.spliceHex)).to.equal(0);
		expect(
			warnings.filter((w) => w === warning),
			'once on this connection'
		).to.have.length(1);
	});

	const spendableOf = (n: INode, channelId: Buffer): bigint =>
		n.node.listChannels().find((c) => c.channelId.equals(channelId))
			?.spendableOutboundMsat ?? 0n;

	async function payOver(
		from: INode,
		to: INode,
		channelId: Buffer,
		amountMsat: bigint
	): Promise<void> {
		await waitFor(
			() => spendableOf(from, channelId) >= amountMsat,
			'a sendable balance'
		);
		const invoice = to.node.createInvoice({
			amountMsat,
			description: 'zcsc'
		});
		const paid = from.node.sendPayment(invoice.bolt11);
		await from.node.waitForPayment(paid.paymentHash, 30_000);
	}

	/** An output of a transaction, unspent (mempool included), or null. */
	async function unspent(txid: string, vout: number): Promise<unknown> {
		return bitcoinRpc('gettxout', [txid, vout, true]);
	}

	it('reorg: the conflict back in the mempool keeps the hold; a block holding the splice lifts it, and both pay', async () => {
		const s = await stage(`zcsc-reorg-${Date.now()}`);
		const conflictTxid = await conflict(s);
		await waitFor(
			() => held(s.alice, s.channelId) && held(s.bob, s.channelId),
			'the full hold on both'
		);
		const info = (await bitcoinRpc('getrawtransaction', [
			conflictTxid,
			true
		])) as { blockhash: string };
		await bitcoinRpc('invalidateblock', [info.blockhash]);
		await sleep(3000);
		const mempool = (await bitcoinRpc('getrawmempool')) as string[];
		expect(mempool, 'the conflict is back in the mempool').to.include(
			conflictTxid
		);
		expect(held(s.alice, s.channelId), 'kept at invalidateblock').to.equal(
			true
		);
		expect(held(s.bob, s.channelId)).to.equal(true);

		const address = (await bitcoinRpc('getnewaddress')) as string;
		await bitcoinRpc('generateblock', [address, [s.spliceHex]]);
		for (const n of [s.alice, s.bob]) {
			await waitFor(
				() => !held(n, s.channelId),
				'the lift at the splice block'
			);
		}
		await mine(1);
		const spendable = (n: INode): bigint =>
			n.node.listChannels().find((c) => c.channelId.equals(s.channelId))
				?.spendableOutboundMsat ?? 0n;
		const pay = async (
			from: INode,
			to: INode,
			amountMsat: bigint
		): Promise<void> => {
			await waitFor(
				() => spendable(from) >= amountMsat,
				'a sendable balance on the lifted channel'
			);
			const invoice = to.node.createInvoice({
				amountMsat,
				description: 'after the lift'
			});
			const paid = from.node.sendPayment(invoice.bolt11);
			await from.node.waitForPayment(paid.paymentHash, 30_000);
		};
		// Bob opened with nothing on his side: the first payment puts him
		// above his channel reserve, so he can pay back over the same channel.
		await pay(s.alice, s.bob, 100_000_000n);
		await pay(s.bob, s.alice, 5_000_000n);
	});

	it('exit: an HTLC each way across the splice and a fulfil during the hold; alice closes on the earlier funding, it confirms, and every output is spent', async () => {
		const tag = `zcsc-exit-${Date.now()}`;
		// The claims of an anchor channel carry no fee of their own: the
		// wallet attaches a coin to each. Stock the pool before the open,
		// while no splice is in the mempool for these blocks to take.
		await provider.prefundFeeInputs(8, 100_000);
		let toBob = Buffer.alloc(0);
		let toAlice = Buffer.alloc(0);
		const s = await stage(tag, async (alice, bob, channelId) => {
			// Bob above his reserve, then a hold invoice each way, parked.
			await payOver(alice, bob, channelId, 200_000_000n);
			const x = bob.node.createInvoice({
				amountMsat: 30_000_000n,
				description: 'across, to bob',
				hold: true
			});
			const y = alice.node.createInvoice({
				amountMsat: 20_000_000n,
				description: 'across, to alice',
				hold: true
			});
			toBob = x.paymentHash;
			toAlice = y.paymentHash;
			// Each side sends once its balance covers the payment: bob's share
			// of the first payment is sendable only once its removal is
			// irrevocable on his side, after alice already saw it paid.
			await waitFor(
				() => spendableOf(alice, channelId) >= 30_000_000n,
				'a sendable balance for alice'
			);
			alice.node.sendPayment(x.bolt11);
			await waitFor(
				() => spendableOf(bob, channelId) >= 20_000_000n,
				'a sendable balance for bob'
			);
			bob.node.sendPayment(y.bolt11);
			const committed = (n: INode): number =>
				[
					...(n.node
						.getChannelManager()
						.getChannel(channelId)
						?.getFullState()
						.htlcs.values() ?? [])
				].filter(
					(h) =>
						(h.paymentHash.equals(toBob) || h.paymentHash.equals(toAlice)) &&
						h.state === 'COMMITTED'
				).length;
			await waitFor(
				() => committed(alice) === 2 && committed(bob) === 2,
				'an HTLC each way, committed on both sides'
			);
			await sleep(1000);
		});
		// Bob's chain view stops at the adoption: he never holds, so his
		// fulfil reaches alice while she is held.
		s.bob.backend.stop();
		await conflict(s);
		await waitFor(() => held(s.alice, s.channelId), 'the full hold');
		// Up to the full hold the splice goes out on each block, as before
		// b1; from the hold on, nothing more, through the close and sweeps.
		const sentAtHold = sent(s.alice, s.spliceHex);
		const info = s.alice.node
			.listChannels()
			.find((c) => c.channelId.equals(s.channelId))!;
		expect(info.fundingConflict).to.include({ exit: 'earlier-funding-close' });

		// Bob settles alice's payment: the preimage is taken, his
		// commitment_signed refused, nothing revoked. Her disconnect then
		// rolls his uncommitted fulfil back (BOLT 2) and he sends it again
		// after each reconnect, so FULFILLED is only ever transient; the
		// preimage stays learned and her payment completes.
		expect(s.bob.node.settleHeldHtlc(toBob)).to.equal(true);
		await s.alice.node.waitForPayment(toBob, 60_000);
		const ch = (): ReturnType<
			ReturnType<LightningNode['getChannelManager']>['getChannel']
		> => s.alice.node.getChannelManager().getChannel(s.channelId);
		expect(
			[...(ch()?.getFullState().htlcs.values() ?? [])].some(
				(h) =>
					h.paymentHash.equals(toBob) &&
					(h.state === 'COMMITTED' || h.state === 'FULFILLED')
			),
			'the HTLC to bob still on the channel'
		).to.equal(true);
		expect(ch()!.getFullState().localCommitmentNumber).to.equal(s.adoptedAt);

		const closed = s.alice.node.forceCloseChannel(s.channelId, destination());
		expect(closed.ok, closed.error ?? '').to.equal(true);
		// The broadcast is asynchronous; bitcoind has it once it is accepted.
		type RpcClose = {
			vin: Array<{ txid: string; vout: number }>;
			vout: Array<{ value: number; n: number }>;
		};
		const fetchClose = async (): Promise<RpcClose> => {
			const deadline = Date.now() + 30_000;
			for (;;) {
				try {
					return (await bitcoinRpc('getrawtransaction', [
						closed.commitmentTxid,
						true
					])) as RpcClose;
				} catch (err) {
					if (Date.now() > deadline) throw err;
					await sleep(500);
				}
			}
		};
		const commitment = await fetchClose();
		const spliceTx = bitcoin.Transaction.fromHex(s.spliceHex);
		const shared = commitment.vin[0];
		expect(
			spliceTx.ins.some(
				(i) =>
					Buffer.from(i.hash).reverse().toString('hex') === shared.txid &&
					i.index === shared.vout
			),
			'the commitment spends the funding the splice spent'
		).to.equal(true);
		const sats = (v: number): number => Math.round(v * 1e8);
		const voutOf = (amount: number): number =>
			commitment.vout.find((o) => sats(o.value) === amount)!.n;
		const yOut = voutOf(20_000);
		const xOut = voutOf(30_000);
		// Alice's balance is the largest output: her to_local.
		const toLocal = [...commitment.vout].sort(
			(a, b) => sats(b.value) - sats(a.value)
		)[0].n;
		// Alice claims bob's HTLC to her with its preimage.
		s.alice.node.settleHeldHtlc(toAlice);
		await mine(1);
		await waitFor(
			() =>
				s.alice.node
					.getChannelManager()
					.getMonitor(s.channelId)
					?.isCommitmentConfirmed() === true,
			'the close on the earlier funding confirmed'
		);
		// Past both HTLC expiries and alice's to_self_delay, a few blocks at
		// a time so the watchers keep up.
		for (let i = 0; i < 8; i++) {
			await mineBlocks(20);
			await sleep(2000);
		}
		await mine(3);
		const txid = closed.commitmentTxid!;
		expect(await unspent(txid, yOut), 'the HTLC to alice claimed').to.equal(
			null
		);
		expect(await unspent(txid, xOut), 'the HTLC to bob timed out').to.equal(
			null
		);
		expect(await unspent(txid, toLocal), 'to_local swept').to.equal(null);
		expect(
			sent(s.alice, s.spliceHex),
			'the splice not sent again once held'
		).to.equal(sentAtHold);
	});

	it("import: a row adopted before the record was kept; bob's export taken before he settles imports, one taken after is refused, and alice's close on the earlier funding confirms with every output spent", async () => {
		const tag = `zcsc-import-${Date.now()}`;
		// The claims of an anchor channel carry no fee of their own: the
		// wallet attaches a coin to each. Stock the pool before the open,
		// while no splice is in the mempool for these blocks to take.
		await provider.prefundFeeInputs(8, 100_000);
		let toBob = Buffer.alloc(0);
		let toAlice = Buffer.alloc(0);
		const s = await stage(tag, async (alice, bob, channelId) => {
			// Bob above his reserve, then a hold invoice each way, parked.
			await payOver(alice, bob, channelId, 200_000_000n);
			const x = bob.node.createInvoice({
				amountMsat: 30_000_000n,
				description: 'across, to bob',
				hold: true
			});
			const y = alice.node.createInvoice({
				amountMsat: 20_000_000n,
				description: 'across, to alice',
				hold: true
			});
			toBob = x.paymentHash;
			toAlice = y.paymentHash;
			await waitFor(
				() => spendableOf(alice, channelId) >= 30_000_000n,
				'a sendable balance for alice'
			);
			alice.node.sendPayment(x.bolt11);
			await waitFor(
				() => spendableOf(bob, channelId) >= 20_000_000n,
				'a sendable balance for bob'
			);
			bob.node.sendPayment(y.bolt11);
			const committed = (n: INode): number =>
				[
					...(n.node
						.getChannelManager()
						.getChannel(channelId)
						?.getFullState()
						.htlcs.values() ?? [])
				].filter(
					(h) =>
						(h.paymentHash.equals(toBob) || h.paymentHash.equals(toAlice)) &&
						h.state === 'COMMITTED'
				).length;
			await waitFor(
				() => committed(alice) === 2 && committed(bob) === 2,
				'an HTLC each way, committed on both sides'
			);
			await sleep(1000);
		});
		const ch = (): ReturnType<
			ReturnType<LightningNode['getChannelManager']>['getChannel']
		> => s.alice.node.getChannelManager().getChannel(s.channelId);
		// A row adopted before 0.47.1: the record deleted and the row written.
		delete writableState(ch()!).unconfirmedSpliceTxs![0].previous;
		(
			s.alice.node as unknown as { persistChannel(id: Buffer): void }
		).persistChannel(s.channelId);
		// Bob's chain view stops at the adoption: he never holds, so his
		// fulfil reaches alice while she is held, and he signs it.
		s.bob.backend.stop();
		await conflict(s);
		await waitFor(() => held(s.alice, s.channelId), 'the full hold');
		const sentAtHold = sent(s.alice, s.spliceHex);
		const listed = (): Record<string, unknown> =>
			s.alice.node.listChannels().find((c) => c.channelId.equals(s.channelId))!
				.fundingConflict as unknown as Record<string, unknown>;
		expect(listed()).to.include({
			exit: 'none',
			exitBlockedBy: 'its signature was not kept (adopted before this version)'
		});

		// Bob has sent no commitment_signed since the adoption: his export
		// now carries his signature over alice's commitment there.
		const exported = s.bob.node.exportEarlierSignature(s.channelId);
		expect(exported.ok, exported.ok ? '' : exported.error).to.equal(true);
		const first = (exported as { file: IEarlierSignatureExport }).file;
		expect(first.remoteCommitmentNumber).to.equal(s.adoptedAt.toString());

		// Bob settles alice's payment: her refusal of his commitment_signed
		// does not undo his cache, now his signature on the splice's funding.
		expect(s.bob.node.settleHeldHtlc(toBob)).to.equal(true);
		await s.alice.node.waitForPayment(toBob, 60_000);
		expect(ch()!.getFullState().localCommitmentNumber).to.equal(s.adoptedAt);
		const again = s.bob.node.exportEarlierSignature(s.channelId);
		expect(again.ok).to.equal(true);
		const second = (again as { file: IEarlierSignatureExport }).file;
		expect(second.commitmentSignature).to.not.equal(first.commitmentSignature);
		const entries = (): string =>
			JSON.stringify(ch()!.getFullState().unconfirmedSpliceTxs, (_k, v) =>
				typeof v === 'bigint' ? v.toString() : v
			);
		const before = entries();
		expect(
			await s.alice.node.importEarlierSignature(s.channelId, second)
		).to.deep.equal({
			ok: false,
			error:
				'Cannot import the earlier funding signature: no candidate earlier funding commitment at commitment number ' +
				`${s.adoptedAt} is covered by the signature (the export's signature is at commitment number ${second.remoteCommitmentNumber})`
		});
		expect(entries(), 'nothing written').to.equal(before);

		// The first export imports, its value read from the chain.
		const imported = await s.alice.node.importEarlierSignature(
			s.channelId,
			first
		);
		expect(imported).to.deep.equal({
			ok: true,
			imported: true,
			exit: 'earlier-funding-close',
			localCommitmentNumber: s.adoptedAt,
			redriven: false
		});
		expect(listed()).to.include({ exit: 'earlier-funding-close' });

		const closed = s.alice.node.forceCloseChannel(s.channelId, destination());
		expect(closed.ok, closed.error ?? '').to.equal(true);
		type RpcClose = {
			vin: Array<{ txid: string; vout: number }>;
			vout: Array<{ value: number; n: number }>;
		};
		const fetchClose = async (): Promise<RpcClose> => {
			const deadline = Date.now() + 30_000;
			for (;;) {
				try {
					return (await bitcoinRpc('getrawtransaction', [
						closed.commitmentTxid,
						true
					])) as RpcClose;
				} catch (err) {
					if (Date.now() > deadline) throw err;
					await sleep(500);
				}
			}
		};
		const commitment = await fetchClose();
		const spliceTx = bitcoin.Transaction.fromHex(s.spliceHex);
		const shared = commitment.vin[0];
		expect(
			spliceTx.ins.some(
				(i) =>
					Buffer.from(i.hash).reverse().toString('hex') === shared.txid &&
					i.index === shared.vout
			),
			'the commitment spends the funding the splice spent'
		).to.equal(true);
		const sats = (v: number): number => Math.round(v * 1e8);
		const voutOf = (amount: number): number =>
			commitment.vout.find((o) => sats(o.value) === amount)!.n;
		const yOut = voutOf(20_000);
		const xOut = voutOf(30_000);
		const toLocal = [...commitment.vout].sort(
			(a, b) => sats(b.value) - sats(a.value)
		)[0].n;
		s.alice.node.settleHeldHtlc(toAlice);
		await mine(1);
		await waitFor(
			() =>
				s.alice.node
					.getChannelManager()
					.getMonitor(s.channelId)
					?.isCommitmentConfirmed() === true,
			'the close on the earlier funding confirmed'
		);
		for (let i = 0; i < 8; i++) {
			await mineBlocks(20);
			await sleep(2000);
		}
		await mine(3);
		const txid = closed.commitmentTxid!;
		expect(await unspent(txid, yOut), 'the HTLC to alice claimed').to.equal(
			null
		);
		expect(await unspent(txid, xOut), 'the HTLC to bob timed out').to.equal(
			null
		);
		expect(await unspent(txid, toLocal), 'to_local swept').to.equal(null);
		expect(
			sent(s.alice, s.spliceHex),
			'the splice not sent again once held'
		).to.equal(sentAtHold);
	});

	it('revoked: one payment after the adoption; held, the force close is refused with its reason', async () => {
		const s = await stage(`zcsc-revoked-${Date.now()}`);
		await payOver(s.alice, s.bob, s.channelId, 50_000_000n);
		const moved = s.alice.node
			.getChannelManager()
			.getChannel(s.channelId)!
			.getFullState().localCommitmentNumber;
		expect(moved > s.adoptedAt, 'past the adoption number').to.equal(true);
		await conflict(s);
		await waitFor(() => held(s.alice, s.channelId), 'the full hold');
		const C = core(s.alice, s);
		const earlier = s.alice.node
			.listChannels()
			.find((c) => c.channelId.equals(s.channelId))!.fundingConflict!;
		const why = 'a later commitment was signed after the adoption';
		expect(earlier).to.include({ exit: 'none', exitBlockedBy: why });
		expect(
			s.alice.node.forceCloseChannel(s.channelId, destination())
		).to.deep.equal({
			ok: false,
			error:
				`Cannot force close: ${C}, so a commitment on it cannot be mined; ` +
				`no commitment on the earlier funding ${earlier.previousFundingTxid} is safe to publish (${why})`
		});
		expect(
			s.alice.node.getChannelManager().getChannel(s.channelId)!.getState()
		).to.equal(ChannelState.NORMAL);
	});
});
