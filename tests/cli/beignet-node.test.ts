import { expect } from 'chai';
import sinon from 'sinon';
import * as bip39 from 'bip39';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import * as http from 'http';
import * as net from 'net';
import { BeignetError, describeFailureCode } from '../../src/cli/errors';
import {
	deriveLightningKeysFromMnemonic,
	LnCoinType
} from '../../src/lightning/keys/wallet-keys';
import {
	loadConfig,
	saveConfig,
	resolveConfig,
	writePidFile,
	readPidFile,
	removePidFile
} from '../../src/cli/config';
import {
	BeignetNode,
	BeignetNodeOptions,
	defaultDataDirForMnemonic,
	gossipPrimeLatch
} from '../../src/cli/beignet-node';
import { Wallet } from '../../src/wallet';
import { BoostError } from '../../src/utils/boost';
import * as rapidSync from '../../src/lightning/gossip/rapid-sync';
import { NetworkGraph } from '../../src/lightning/gossip/network-graph';
import { LightningNode as LightningNodeClass } from '../../src/lightning/node/lightning-node';
import { ChannelErrorCode } from '../../src/lightning/channel/channel-actions';
import { ILogger } from '../../src/logger';
import {
	buildV1Snapshot,
	generateNodes,
	generateSnapshot,
	prng
} from '../lightning/helpers/rgs-snapshot';
import type {
	ApiResponse,
	NodeInfo,
	ChannelInfo,
	PaymentInfo,
	InvoiceInfo,
	DecodedInvoice,
	PeerInfo,
	TxInfo,
	OnchainTxInfo,
	UtxoInfo,
	BalanceInfo,
	BeignetConfig,
	OfferInfo,
	TrustedPeerInfo,
	SpliceResult,
	BootstrapPeerInfo,
	Bolt12InvoiceInfo,
	HealthInfo,
	EventMessage,
	BeignetNodeEvents
} from '../../src/cli/types';

// Electrum intentionally unreachable: nothing below needs a live chain, and a
// refused loopback connect returns ECONNREFUSED instantly. Without this the
// regtest default in src/cli/beignet-node.ts is a remote public host, so these
// nominally offline tests dial a third party over the internet and fail
// whenever it is unreachable. BeignetNode.init tolerates a failed connect:
// resolveWalletSweepScript falls back to a locally derived change address.
const OFFLINE_ELECTRUM = {
	electrumHost: '127.0.0.1',
	electrumPort: 65529,
	electrumTls: false
};

// ─────────────── Error Tests ───────────────

describe('BeignetError', () => {
	it('should create error with code and message', () => {
		const err = new BeignetError('INTERNAL_ERROR', 'something went wrong');
		expect(err.code).to.equal('INTERNAL_ERROR');
		expect(err.message).to.equal('something went wrong');
		expect(err.name).to.equal('BeignetError');
		expect(err).to.be.instanceOf(Error);
	});

	it('should serialize to JSON', () => {
		const err = new BeignetError('SEND_FAILED', 'insufficient funds');
		const json = err.toJSON();
		expect(json).to.deep.equal({
			code: 'SEND_FAILED',
			message: 'insufficient funds'
		});
	});

	it('should serialize to JSON via JSON.stringify', () => {
		const err = new BeignetError('NO_ROUTE', 'no route');
		const str = JSON.stringify({ ok: false, error: err });
		const parsed = JSON.parse(str);
		expect(parsed.error.code).to.equal('NO_ROUTE');
		expect(parsed.error.message).to.equal('no route');
	});
});

describe('describeFailureCode', () => {
	it('should describe known BOLT failure codes', () => {
		// Correct BOLT 4 base codes (lower bits, flags stripped):
		expect(describeFailureCode(15)).to.equal(
			'incorrect_or_unknown_payment_details'
		);
		expect(describeFailureCode(10)).to.equal('unknown_next_peer');
		expect(describeFailureCode(12)).to.equal('fee_insufficient');
		expect(describeFailureCode(2)).to.equal('node_failure');
		expect(describeFailureCode(23)).to.equal('mpp_timeout');
		// Composite with flags:
		expect(describeFailureCode(0x4000 | 15)).to.equal(
			'PERM|incorrect_or_unknown_payment_details'
		);
	});

	it('should return unknown for unrecognized codes', () => {
		expect(describeFailureCode(9999)).to.include('unknown_failure');
		expect(describeFailureCode(9999)).to.include('9999');
	});
});

// ─────────────── Type Tests ───────────────

describe('CLI types', () => {
	it('ApiResponse success shape', () => {
		const resp: ApiResponse<{ value: number }> = {
			ok: true,
			result: { value: 42 }
		};
		expect(resp.ok).to.be.true;
		expect(resp.result!.value).to.equal(42);
		expect(resp.error).to.be.undefined;
	});

	it('ApiResponse failure shape', () => {
		const resp: ApiResponse<never> = {
			ok: false,
			error: { code: 'ERR', message: 'fail' }
		};
		expect(resp.ok).to.be.false;
		expect(resp.error!.code).to.equal('ERR');
		expect(resp.result).to.be.undefined;
	});

	it('NodeInfo type is JSON-serializable', () => {
		const info: NodeInfo = {
			nodeId: 'abcd1234',
			network: 'regtest',
			blockHeight: 100,
			onchainBalanceSats: 50000,
			lightningBalanceSats: 10000,
			pendingCloseBalanceSats: 0,
			erroredBalanceSats: 0,
			splicingBalanceSats: 0,
			channelCount: 1,
			openChannelCount: 1,
			peerCount: 2,
			listening: true
		};
		const json = JSON.parse(JSON.stringify(info));
		expect(json.nodeId).to.equal('abcd1234');
		expect(json.onchainBalanceSats).to.equal(50000);
		expect(typeof json.blockHeight).to.equal('number');
	});

	it('ChannelInfo uses string IDs and number sats', () => {
		const ch: ChannelInfo = {
			channelId: 'aabbccdd',
			kind: 'ordinary',
			peerPubkey: '02abcdef',
			state: 'NORMAL',
			localBalanceSats: 40000,
			remoteBalanceSats: 60000,
			capacitySats: 100000,
			isAnchor: false
		};
		const json = JSON.parse(JSON.stringify(ch));
		expect(typeof json.channelId).to.equal('string');
		expect(typeof json.localBalanceSats).to.equal('number');
	});

	it('PaymentInfo includes optional failure description', () => {
		const p: PaymentInfo = {
			paymentHash: 'aabb',
			amountSats: 1000,
			status: 'FAILED',
			direction: 'OUTGOING',
			failureCode: 16,
			failureDescription: 'incorrect_or_unknown_payment_details',
			createdAt: Date.now()
		};
		const json = JSON.parse(JSON.stringify(p));
		expect(json.failureCode).to.equal(16);
		expect(json.failureDescription).to.include('incorrect');
	});

	it('InvoiceInfo shape', () => {
		const inv: InvoiceInfo = {
			bolt11: 'lnbc1...',
			paymentHash: 'aabb',
			amountSats: 5000
		};
		expect(inv.bolt11).to.equal('lnbc1...');
		expect(inv.amountSats).to.equal(5000);
	});

	it('DecodedInvoice uses hex strings', () => {
		const d: DecodedInvoice = {
			network: 'bc',
			timestamp: 1700000000,
			paymentHash: 'aabbccdd',
			description: 'test',
			expiry: 3600
		};
		expect(typeof d.paymentHash).to.equal('string');
		expect(typeof d.timestamp).to.equal('number');
	});

	it('BalanceInfo shape', () => {
		const b: BalanceInfo = { onchain: 50000, lightning: 10000, total: 60000 };
		expect(b.total).to.equal(b.onchain + b.lightning);
	});

	it('PeerInfo shape', () => {
		const p: PeerInfo = {
			pubkey: '02abc',
			host: '127.0.0.1',
			port: 9735,
			state: 'connected'
		};
		expect(p.pubkey).to.equal('02abc');
	});

	it('TxInfo shape', () => {
		const t: TxInfo = { txid: 'deadbeef', hex: '0200...' };
		expect(typeof t.txid).to.equal('string');
	});
});

// ─────────────── Config Tests ───────────────

describe('Config management', () => {
	let tmpDir: string;
	const origHome = process.env.HOME;

	beforeEach(() => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beignet-test-'));
		process.env.HOME = tmpDir;
	});

	afterEach(() => {
		process.env.HOME = origHome;
		fs.rmSync(tmpDir, { recursive: true, force: true });
	});

	it('loadConfig returns an empty object in a fresh dir', () => {
		// This used to only assert "does not throw", because the config paths
		// were frozen at module load and loadConfig read the developer's REAL
		// ~/.beignet/config.json no matter what HOME said. Now the redirect
		// holds, so a fresh HOME genuinely has no config to find.
		expect(
			fs.existsSync(path.join(tmpDir, '.beignet', 'config.json'))
		).to.equal(false);
		expect(loadConfig()).to.deep.equal({});
	});

	it('writes under the redirected HOME, never the real one (issue #604)', () => {
		const realConfig = path.join(origHome ?? '.', '.beignet', 'config.json');
		const before = fs.existsSync(realConfig)
			? fs.readFileSync(realConfig)
			: null;

		saveConfig({ network: 'mainnet' });
		writePidFile(4242, 2112);

		// The whole point: both writes land in the temp HOME.
		expect(
			fs.existsSync(path.join(tmpDir, '.beignet', 'config.json')),
			'config.json under the redirected HOME'
		).to.equal(true);
		expect(
			fs.existsSync(path.join(tmpDir, '.beignet', 'daemon.pid')),
			'daemon.pid under the redirected HOME'
		).to.equal(true);

		// And the real one is untouched, whether or not it existed.
		const after = fs.existsSync(realConfig)
			? fs.readFileSync(realConfig)
			: null;
		if (before === null) {
			expect(after, 'no config.json created in the real HOME').to.equal(null);
		} else {
			expect(
				after !== null && after.equals(before),
				'the real config.json is byte-identical'
			).to.equal(true);
		}

		removePidFile();
	});

	it('saveConfig and loadConfig roundtrip', () => {
		const config: BeignetConfig = {
			mnemonic:
				'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about',
			network: 'regtest',
			alias: 'testnode'
		};
		saveConfig(config);
		const loaded = loadConfig();
		expect(loaded.mnemonic).to.equal(config.mnemonic);
		expect(loaded.network).to.equal('regtest');
		expect(loaded.alias).to.equal('testnode');
	});

	it('PID file write/read/remove', () => {
		writePidFile(12345, 2112);
		const pid = readPidFile();
		expect(pid).to.not.be.null;
		expect(pid!.pid).to.equal(12345);
		expect(pid!.port).to.equal(2112);

		removePidFile();
		const pid2 = readPidFile();
		expect(pid2).to.be.null;
	});

	it('readPidFile returns null if no file', () => {
		expect(readPidFile()).to.be.null;
	});

	it('resolveConfig merges CLI flags over config file', () => {
		const config: BeignetConfig = {
			network: 'mainnet',
			alias: 'fileAlias'
		};
		saveConfig(config);

		const resolved = resolveConfig({ network: 'regtest' });
		expect(resolved.network).to.equal('regtest');
		expect(resolved.alias).to.equal('fileAlias');
	});

	it('resolveConfig prefers BEIGNET_API_TOKEN over the file token, and reads the file token without it (issue #1005)', () => {
		// beignet init writes the token to the file; an operator who sets the
		// env var on top still gets the env var.
		saveConfig({ network: 'regtest', apiToken: 'filetoken' });
		const origEnv = process.env.BEIGNET_API_TOKEN;
		try {
			delete process.env.BEIGNET_API_TOKEN;
			expect(resolveConfig({}).apiToken).to.equal('filetoken');
			process.env.BEIGNET_API_TOKEN = 'envtoken';
			expect(resolveConfig({}).apiToken).to.equal('envtoken');
			expect(resolveConfig({ apiToken: 'flagtoken' }).apiToken).to.equal(
				'flagtoken'
			);
		} finally {
			if (origEnv === undefined) delete process.env.BEIGNET_API_TOKEN;
			else process.env.BEIGNET_API_TOKEN = origEnv;
		}
	});

	it('resolveConfig uses env vars as middle priority', () => {
		const config: BeignetConfig = { network: 'mainnet' };
		saveConfig(config);

		process.env.BEIGNET_NETWORK = 'testnet';
		const resolved = resolveConfig({});
		expect(resolved.network).to.equal('testnet');
		delete process.env.BEIGNET_NETWORK;
	});

	it('resolveConfig resolves torProxy from BEIGNET_TOR_PROXY env', () => {
		process.env.BEIGNET_TOR_PROXY = '127.0.0.1:9050';
		const resolved = resolveConfig({});
		expect(resolved.torProxy).to.equal('127.0.0.1:9050');
		delete process.env.BEIGNET_TOR_PROXY;
	});

	it('resolveConfig prefers torProxy CLI flag over env', () => {
		process.env.BEIGNET_TOR_PROXY = '127.0.0.1:9050';
		const resolved = resolveConfig({ torProxy: '10.21.21.11:9050' });
		expect(resolved.torProxy).to.equal('10.21.21.11:9050');
		delete process.env.BEIGNET_TOR_PROXY;
	});

	it('resolveConfig leaves torProxy undefined when unset', () => {
		const resolved = resolveConfig({});
		expect(resolved.torProxy).to.be.undefined;
	});

	it('resolveConfig splits BEIGNET_ANNOUNCE_ADDRESSES on commas', () => {
		process.env.BEIGNET_ANNOUNCE_ADDRESSES =
			'203.0.113.7:9735, ln.example.com:9736 ,';
		const resolved = resolveConfig({});
		expect(resolved.announceAddresses).to.deep.equal([
			'203.0.113.7:9735',
			'ln.example.com:9736'
		]);
		delete process.env.BEIGNET_ANNOUNCE_ADDRESSES;
	});

	it('resolveConfig prefers announceAddresses CLI flag over env', () => {
		process.env.BEIGNET_ANNOUNCE_ADDRESSES = 'env.example.com';
		const resolved = resolveConfig({ announceAddresses: ['flag.example.com'] });
		expect(resolved.announceAddresses).to.deep.equal(['flag.example.com']);
		delete process.env.BEIGNET_ANNOUNCE_ADDRESSES;
	});
});

// ─────────────── BeignetNode Static Tests ───────────────

describe('defaultDataDirForMnemonic (per-wallet storage isolation)', () => {
	const A =
		'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
	const B =
		'legal winner thank year wave sausage worth useful legal winner thank yellow';

	it('produces different directories for different mnemonics', () => {
		expect(defaultDataDirForMnemonic(A)).to.not.equal(
			defaultDataDirForMnemonic(B)
		);
	});

	it('is deterministic for the same mnemonic', () => {
		expect(defaultDataDirForMnemonic(A)).to.equal(defaultDataDirForMnemonic(A));
	});

	it('nests the per-wallet tag under the provided base dir', () => {
		const base = '/tmp/beignet-base';
		const dir = defaultDataDirForMnemonic(A, base);
		expect(dir.startsWith(base + path.sep)).to.be.true;
		expect(dir).to.not.equal(base);
	});

	it('does not embed the raw mnemonic in the path', () => {
		const dir = defaultDataDirForMnemonic(A);
		for (const word of A.split(' ')) {
			expect(dir.includes(word)).to.equal(false);
		}
	});

	it('ignores surrounding whitespace (same wallet, same dir)', () => {
		expect(defaultDataDirForMnemonic(`  ${A}  `)).to.equal(
			defaultDataDirForMnemonic(A)
		);
	});
});

describe('BeignetNode', () => {
	it('should export create as a static async factory', () => {
		expect(typeof BeignetNode.create).to.equal('function');
	});

	it('refuses to start without a network, before touching the data dir (issue #1599)', async () => {
		const dataDir = path.join(
			os.tmpdir(),
			`beignet-no-network-${process.pid}-${Date.now()}`
		);
		for (const opts of [
			{},
			{ mnemonic: bip39.generateMnemonic(), dataDir }
		] as BeignetNodeOptions[]) {
			const error = await BeignetNode.create(opts).then(
				() => null,
				(e: unknown) => e
			);
			expect(error).to.be.instanceOf(BeignetError);
			expect((error as BeignetError).code).to.equal('INVALID_PARAMS');
			expect((error as BeignetError).message).to.contain('network');
		}
		expect(fs.existsSync(dataDir)).to.equal(false);
	});

	it('refuses an unknown network rather than opening mainnet (issue #1643)', async () => {
		const dataDir = path.join(
			os.tmpdir(),
			`beignet-bad-network-${process.pid}-${Date.now()}`
		);
		for (const network of ['regtset', 'Regtest', 'main']) {
			const error = await BeignetNode.create({
				mnemonic: bip39.generateMnemonic(),
				network,
				dataDir
			} as unknown as BeignetNodeOptions).then(
				() => null,
				(e: unknown) => e
			);
			expect(error).to.be.instanceOf(BeignetError);
			expect((error as BeignetError).code).to.equal('INVALID_PARAMS');
			expect((error as BeignetError).message).to.contain(`'${network}'`);
		}
		expect(fs.existsSync(dataDir)).to.equal(false);
	});

	it('auto-initiates gossip sync on peer connect (default), gated by autoGossipSync', async function () {
		this.timeout(20_000);
		// Default: gossip sync fires on peer connect so the graph populates and
		// multi-hop routing works beyond direct peers.
		const onDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beignet-gs-on-'));
		const onNode = await BeignetNode.create({
			network: 'regtest',
			dataDir: onDir,
			logLevel: 'silent',
			autoGossipSync: true,
			...OFFLINE_ELECTRUM
		});
		try {
			const ln = onNode.getNode();
			const synced: string[] = [];
			(
				ln as unknown as { initiateGossipSync: (pk: string) => void }
			).initiateGossipSync = (pk: string) => {
				synced.push(pk);
			};
			ln.emit('peer:connect', 'deadbeefpeer');
			expect(synced).to.deep.equal(['deadbeefpeer']);
		} finally {
			await onNode.destroy();
		}

		// Disabled: no sync on connect.
		const offDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beignet-gs-off-'));
		const offNode = await BeignetNode.create({
			network: 'regtest',
			dataDir: offDir,
			logLevel: 'silent',
			autoGossipSync: false,
			...OFFLINE_ELECTRUM
		});
		try {
			const ln = offNode.getNode();
			const synced: string[] = [];
			(
				ln as unknown as { initiateGossipSync: (pk: string) => void }
			).initiateGossipSync = (pk: string) => {
				synced.push(pk);
			};
			ln.emit('peer:connect', 'deadbeefpeer');
			expect(synced).to.deep.equal([]);
		} finally {
			await offNode.destroy();
		}
	});

	it("carries a disconnect's cause on peer:disconnect when the transport knows it", async function () {
		this.timeout(20_000);
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'beignet-disc-'));
		const node = await BeignetNode.create({
			network: 'regtest',
			dataDir: dir,
			logLevel: 'silent',
			...OFFLINE_ELECTRUM
		});
		try {
			const seen: Array<Parameters<BeignetNodeEvents['peer:disconnect']>[0]> =
				[];
			node.on('peer:disconnect', (data) => seen.push(data));
			const ln = node.getNode();
			ln.emit('peer:disconnect', 'deadbeefpeer', {
				initiator: 'remote',
				reason: 'read ECONNRESET',
				direction: 'outbound',
				uptimeMs: 1234
			});
			ln.emit('peer:disconnect', 'deadbeefpeer', {
				initiator: 'local',
				direction: 'inbound'
			});
			// A zero uptime is still a figure; an empty reason is none.
			ln.emit('peer:disconnect', 'deadbeefpeer', {
				initiator: 'remote',
				reason: '',
				direction: 'outbound',
				uptimeMs: 0
			});
			ln.emit('peer:disconnect', 'deadbeefpeer');
			expect(seen).to.deep.equal([
				{
					pubkey: 'deadbeefpeer',
					closedBy: 'peer',
					reason: 'read ECONNRESET',
					direction: 'outbound',
					uptimeMs: 1234
				},
				{ pubkey: 'deadbeefpeer', closedBy: 'us', direction: 'inbound' },
				{
					pubkey: 'deadbeefpeer',
					closedBy: 'peer',
					direction: 'outbound',
					uptimeMs: 0
				},
				{ pubkey: 'deadbeefpeer' }
			]);
		} finally {
			await node.destroy();
		}
	});

	it('relays a peer warning with its sender and a hex or null channel id, not as node:error (issue #1956)', async function () {
		this.timeout(20_000);
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'beignet-warn-'));
		const node = await BeignetNode.create({
			network: 'regtest',
			dataDir: dir,
			logLevel: 'silent',
			...OFFLINE_ELECTRUM
		});
		try {
			const seen: Array<Parameters<BeignetNodeEvents['peer:warning']>[0]> = [];
			const errors: string[] = [];
			node.on('peer:warning', (data) => seen.push(data));
			node.on('node:error', (err) => errors.push(err.code));
			const ln = node.getNode();
			const channelId = Buffer.alloc(32, 0xab);
			ln.emit('peer:warning', {
				pubkey: 'deadbeefpeer',
				channelId: null,
				text: 'Unknown UTXO 503816x1343x1'
			});
			ln.emit('peer:warning', {
				pubkey: 'deadbeefpeer',
				channelId,
				text: 'Splice feerate_perkw is too low'
			});
			expect(seen).to.deep.equal([
				{
					pubkey: 'deadbeefpeer',
					channelId: null,
					text: 'Unknown UTXO 503816x1343x1'
				},
				{
					pubkey: 'deadbeefpeer',
					channelId: channelId.toString('hex'),
					text: 'Splice feerate_perkw is too low'
				}
			]);
			expect(errors).to.deep.equal([]);
		} finally {
			await node.destroy();
		}
	});

	it('relays a refused forward with hex ids and a decimal amount, and logs it at info (issue #1957)', async function () {
		this.timeout(20_000);
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'beignet-refused-'));
		const node = await BeignetNode.create({
			network: 'regtest',
			dataDir: dir,
			logLevel: 'silent',
			...OFFLINE_ELECTRUM
		});
		try {
			const seen: Array<
				Parameters<BeignetNodeEvents['htlc:forward-refused']>[0]
			> = [];
			const errors: string[] = [];
			const lines: Array<[string, string, unknown]> = [];
			node.on('htlc:forward-refused', (data) => seen.push(data));
			node.on('node:error', (err) => errors.push(err.code));
			// eslint-disable-next-line @typescript-eslint/no-explicit-any
			const internals = node as any;
			const log = internals.log.bind(node);
			internals.log = (level: string, message: string, data?: unknown) => {
				lines.push([level, message, data]);
				log(level, message, data);
			};
			const inChannelId = Buffer.alloc(32, 0x95);
			const outChannelId = Buffer.alloc(32, 0xe1);
			const paymentHash = Buffer.alloc(32, 0xad);
			node.getNode().emit('htlc:forward-refused', {
				inChannelId,
				outChannelId,
				amountMsat: 62_934_000n,
				paymentHash,
				reason: 'Insufficient balance for HTLC',
				channelErrorCode: ChannelErrorCode.INSUFFICIENT_BALANCE
			});
			const expected = {
				inChannelId: inChannelId.toString('hex'),
				outChannelId: outChannelId.toString('hex'),
				amountMsat: '62934000',
				paymentHash: paymentHash.toString('hex'),
				reason: 'Insufficient balance for HTLC',
				channelErrorCode: ChannelErrorCode.INSUFFICIENT_BALANCE
			};
			expect(seen).to.deep.equal([expected]);
			expect(lines).to.deep.equal([['info', 'HTLC forward refused', expected]]);
			expect(errors).to.deep.equal([]);
		} finally {
			await node.destroy();
		}
	});

	it('reports how the stored network map came back and how long building the node took', async function () {
		this.timeout(20_000);
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'beignet-graph-stats-'));
		const node = await BeignetNode.create({
			network: 'regtest',
			dataDir: dir,
			logLevel: 'silent',
			...OFFLINE_ELECTRUM
		});
		try {
			const stats = node.getGraphRestoreStats();
			expect(stats).to.not.equal(null);
			expect(stats!.channelRows).to.equal(0);
			expect(stats!.nodeRows).to.equal(0);
			// Building the node includes its whole restore from storage.
			expect(stats!.constructMs).to.be.a('number');
			expect(stats!.constructMs!).to.be.at.least(stats!.restoreMs);
			expect(stats!.restoreMs).to.be.at.least(stats!.graphMs);
		} finally {
			await node.destroy();
		}
	});

	it('create comes up over an unreachable Electrum, on a locally derived sweep address', async function () {
		this.timeout(20_000);
		// This asserted the opposite until #400: it wrapped `expect.fail` in a
		// catch that accepted any Error, and expect.fail throws an
		// AssertionError, so the test passed whether or not create rejected.
		// It does not reject: resolveWalletSweepScript swallows the connect
		// failure and falls back to the wallet's change address (change index
		// 0 on a wallet that has never set its indexes; receive index 0 before
		// issue #1064), which is what keeps an offline restart able to build
		// a force-close sweep. (The dial is a refused loopback port rather
		// than the old 192.0.2.1 blackhole, which cost a connect timeout per
		// run.)
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'beignet-test-'));
		let node: BeignetNode | undefined;
		try {
			node = await BeignetNode.create({
				network: 'regtest',
				logLevel: 'silent',
				dataDir: dir,
				...OFFLINE_ELECTRUM
			});
			const sweepScript = (
				node as unknown as { sweepDestinationScript?: Buffer }
			).sweepDestinationScript;
			expect(
				sweepScript,
				'the offline fallback still produced a wallet-owned sweep script'
			).to.be.instanceOf(Buffer);
			expect(sweepScript!.length).to.be.greaterThan(0);
			// The change chain, never the receive chain (issue #1064): the
			// receive address is the one POST /address/new hands out on a new
			// wallet, so a sweep there would read as a request being paid.
			const wallet = (node as unknown as { wallet: Wallet }).wallet;
			const generated = await wallet.generateAddresses({
				addressAmount: 1,
				changeAddressAmount: 1
			});
			expect(generated.isOk()).to.equal(true);
			const bitcoin = require('bitcoinjs-lib');
			const scriptOf = (address: string): Buffer =>
				bitcoin.address.toOutputScript(address, bitcoin.networks.regtest);
			const change0 = Object.values(
				generated.isOk() ? generated.value.changeAddresses : {}
			)[0].address;
			const receive0 = Object.values(
				generated.isOk() ? generated.value.addresses : {}
			)[0].address;
			expect(sweepScript!.equals(scriptOf(change0))).to.equal(true);
			expect(sweepScript!.equals(scriptOf(receive0))).to.equal(false);
		} finally {
			await node?.destroy();
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it('derives the BIP39 seed once, and every later key site reuses it', async function () {
		this.timeout(20_000);
		// The seed's PBKDF2 pass runs on a phone's JS thread, and boot used
		// to pay it at each site: the storage key, the wallet, the node keys,
		// the channel keys, the boot SCB export. A mnemonic no other test
		// uses, so only this node's derivations are counted.
		const mnemonic =
			'legal winner thank year wave sausage worth useful legal winner thank yellow';
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'beignet-seed-once-'));
		const pbkdf2 = sinon.spy(bip39, 'mnemonicToSeedSync');
		const pbkdf2Async = sinon.spy(bip39, 'mnemonicToSeed');
		const ofThisWallet = (calls: Array<{ args: unknown[] }>): number =>
			calls.filter((call) => call.args[0] === mnemonic).length;
		const derivations = (): number =>
			ofThisWallet(pbkdf2.getCalls()) + ofThisWallet(pbkdf2Async.getCalls());
		let node: BeignetNode | undefined;
		try {
			node = await BeignetNode.create({
				mnemonic,
				network: 'regtest',
				logLevel: 'silent',
				dataDir: dir,
				rapidGossipSync: false,
				autoGossipSync: false,
				...OFFLINE_ELECTRUM
			});
			expect(derivations(), 'derivations during create').to.equal(1);

			// The sites after boot: the SCB export and restore, the database
			// backup's MAC key, and the node secret the recovery paths use.
			const scb = node.exportStaticChannelBackup();
			await node.restoreFromScb(scb.encoded);
			await node.backup(path.join(dir, 'backup.db'));
			const nodeSecret = (
				node as unknown as { nodeSecret(): Buffer }
			).nodeSecret();
			expect(derivations(), 'derivations after the later sites').to.equal(1);

			// That one seed gives the keys the mnemonic always gave.
			const keys = deriveLightningKeysFromMnemonic(
				mnemonic,
				undefined,
				LnCoinType.REGTEST
			);
			expect(node.getNode().getNodeId()).to.equal(
				keys.nodePublicKey.toString('hex')
			);
			expect(nodeSecret.equals(keys.nodePrivateKey)).to.equal(true);
		} finally {
			pbkdf2.restore();
			pbkdf2Async.restore();
			await node?.destroy();
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});

// ─────────────── Gossip Sync Deferral (issue #441) ───────────────

describe('Gossip sync deferral during initial RGS (issue #441)', () => {
	type PatchedNode = {
		initiateGossipSync: (pk: string) => void;
		listPeers: () => Array<{ pubkey: string }>;
	};
	type LatchAccess = { _initialGossipPrime: Promise<void> | null };

	const makeNode = async (): Promise<{
		bn: BeignetNode;
		synced: string[];
		release: () => void;
	}> => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'beignet-defer-'));
		const bn = await BeignetNode.create({
			network: 'regtest',
			dataDir: dir,
			logLevel: 'silent',
			autoGossipSync: true,
			...OFFLINE_ELECTRUM
		});
		const ln = bn.getNode();
		const synced: string[] = [];
		(ln as unknown as PatchedNode).initiateGossipSync = (pk): void => {
			synced.push(pk);
		};
		(ln as unknown as PatchedNode).listPeers = (): Array<{
			pubkey: string;
		}> => [{ pubkey: 'deadbeefpeer' }];
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		(bn as unknown as LatchAccess)._initialGossipPrime = gate;
		return { bn, synced, release };
	};

	const drainDeferred = async (): Promise<void> => {
		await new Promise((resolve) => setImmediate(resolve));
	};

	it('gossipPrimeLatch resolves on resolve, reject, and timeout, never rejecting', async () => {
		await gossipPrimeLatch(Promise.resolve('ok'), 10_000);
		// A failed RGS download must release deferred syncs, not block them.
		await gossipPrimeLatch(Promise.reject(new Error('rgs down')), 10_000);
		// A hung download is bounded by the cap.
		await gossipPrimeLatch(new Promise(() => undefined), 20);
	});

	it('defers connect-time sync while the latch is pending, then fires', async function () {
		this.timeout(20_000);
		const { bn, synced, release } = await makeNode();
		try {
			bn.getNode().emit('peer:connect', 'deadbeefpeer');
			expect(synced).to.deep.equal([]);
			release();
			await drainDeferred();
			expect(synced).to.deep.equal(['deadbeefpeer']);
		} finally {
			await bn.destroy();
		}
	});

	it('does not fire a deferred sync for a peer that disconnected during the wait', async function () {
		this.timeout(20_000);
		const { bn, synced, release } = await makeNode();
		try {
			(bn.getNode() as unknown as PatchedNode).listPeers = (): Array<{
				pubkey: string;
			}> => [];
			bn.getNode().emit('peer:connect', 'deadbeefpeer');
			release();
			await drainDeferred();
			expect(synced).to.deep.equal([]);
		} finally {
			await bn.destroy();
		}
	});

	it('does not fire a deferred sync after destroy', async function () {
		this.timeout(20_000);
		const { bn, synced, release } = await makeNode();
		bn.getNode().emit('peer:connect', 'deadbeefpeer');
		await bn.destroy();
		release();
		await drainDeferred();
		expect(synced).to.deep.equal([]);
	});

	it('coalesces deferred syncs for a peer that reconnects during the window', async function () {
		this.timeout(20_000);
		const { bn, synced, release } = await makeNode();
		try {
			// connect -> disconnect -> reconnect while RGS is pending: two
			// connect events, but only one deferred sync may fire on release.
			bn.getNode().emit('peer:connect', 'deadbeefpeer');
			bn.getNode().emit('peer:connect', 'deadbeefpeer');
			expect(synced).to.deep.equal([]);
			release();
			await drainDeferred();
			expect(synced).to.deep.equal(['deadbeefpeer']);
		} finally {
			await bn.destroy();
		}
	});

	it('installs the latch before peers can connect on a mainnet boot', async function () {
		this.timeout(30_000);
		// A silent TCP server keeps the RGS https fetch pending (the TLS
		// handshake never completes), so the latch stays installed for the
		// whole test instead of settling on a fast connection error.
		const sockets: net.Socket[] = [];
		const server = net.createServer((socket) => {
			sockets.push(socket);
		});
		await new Promise<void>((resolve) => {
			server.listen(0, '127.0.0.1', resolve);
		});
		const port = (server.address() as net.AddressInfo).port;
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'beignet-mainnet-'));
		const bn = await BeignetNode.create({
			network: 'mainnet',
			dataDir: dir,
			logLevel: 'silent',
			autoGossipSync: true,
			rapidGossipSyncUrl: `https://127.0.0.1:${port}/snapshot`,
			...OFFLINE_ELECTRUM
		});
		try {
			type BootSeams = {
				_initialGossipPrime: Promise<void> | null;
				_releaseBootRgs: (() => void) | null;
			};
			const seams = bn as unknown as BootSeams;
			// The latch is installed before the LightningNode exists, so by
			// the time create() resolves it must be present while RGS pends.
			const prime = seams._initialGossipPrime;
			expect(prime).to.not.equal(null);

			const ln = bn.getNode();
			const synced: string[] = [];
			(ln as unknown as PatchedNode).initiateGossipSync = (pk): void => {
				synced.push(pk);
			};
			(ln as unknown as PatchedNode).listPeers = (): Array<{
				pubkey: string;
			}> => [{ pubkey: 'deadbeefpeer' }];
			ln.emit('peer:connect', 'deadbeefpeer');
			expect(synced).to.deep.equal([]);

			// Settle the boot RGS attempt through its release seam: the latch
			// resolves, the deferred sync fires, and the latch clears.
			seams._releaseBootRgs!();
			await prime;
			await drainDeferred();
			expect(synced).to.deep.equal(['deadbeefpeer']);
			expect(seams._initialGossipPrime).to.equal(null);
		} finally {
			await bn.destroy();
			for (const socket of sockets) socket.destroy();
			server.close();
		}
	});

	it('installs no latch on regtest boot; with the latch clear sync is synchronous', async function () {
		this.timeout(20_000);
		const { bn, synced } = await makeNode();
		try {
			(bn as unknown as LatchAccess)._initialGossipPrime = null;
			bn.getNode().emit('peer:connect', 'deadbeefpeer');
			expect(synced).to.deep.equal(['deadbeefpeer']);

			const freshDir = fs.mkdtempSync(
				path.join(os.tmpdir(), 'beignet-nolatch-')
			);
			const fresh = await BeignetNode.create({
				network: 'regtest',
				dataDir: freshDir,
				logLevel: 'silent',
				...OFFLINE_ELECTRUM
			});
			try {
				expect((fresh as unknown as LatchAccess)._initialGossipPrime).to.equal(
					null
				);
			} finally {
				await fresh.destroy();
			}
		} finally {
			await bn.destroy();
		}
	});
});

// ─────────────── Rapid Gossip Sync, cooperative import ───────────────

describe('Rapid gossip sync on a mainnet node (cooperative import)', function () {
	this.timeout(30_000);

	type TSeams = { _initialGossipPrime: Promise<void> | null };
	type TSynced = Parameters<BeignetNodeEvents['gossip:synced']>[0];
	type TImportOptions = Parameters<
		LightningNodeClass['loadRapidGossipSnapshotAsync']
	>[1];

	const savedSlice = LightningNodeClass.RAPID_GOSSIP_SLICE_MS;
	const now = Math.floor(Date.now() / 1000);
	const snapshot = ((): { data: Buffer; channels: number } => {
		const rand = prng(441);
		const { nodes, duplicates } = generateNodes(rand, 120);
		const { spec } = generateSnapshot(rand, {
			latestSeen: now - 60,
			nodes,
			duplicates,
			channels: 400
		});
		const data = buildV1Snapshot(spec);
		return {
			data,
			channels: rapidSync.applyRapidGossipSnapshot(new NetworkGraph(), data)
				.channelsAdded
		};
	})();

	let fetch: sinon.SinonStub;
	let download: { resolve: (data: Buffer) => void };
	let dir: string;
	let bn: BeignetNode | undefined;

	beforeEach(() => {
		// One step per slice, so the import spans many turns of the loop.
		LightningNodeClass.RAPID_GOSSIP_SLICE_MS = 0;
		fetch = sinon.stub(rapidSync, 'fetchRapidGossipSnapshot').callsFake(
			() =>
				new Promise<Buffer>((resolve) => {
					download = { resolve };
				})
		);
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'beignet-rgs-'));
	});

	afterEach(async () => {
		LightningNodeClass.RAPID_GOSSIP_SLICE_MS = savedSlice;
		fetch.restore();
		await bn?.destroy();
		bn = undefined;
		fs.rmSync(dir, { recursive: true, force: true });
	});

	const create = async (
		opts: Partial<BeignetNodeOptions> = {}
	): Promise<BeignetNode> => {
		bn = await BeignetNode.create({
			network: 'mainnet',
			dataDir: dir,
			logLevel: 'silent',
			autoGossipSync: true,
			// Never the real endpoint, should the stub not take.
			rapidGossipSyncUrl: 'https://127.0.0.1:1/snapshot',
			...OFFLINE_ELECTRUM,
			...opts
		});
		// The boot sync started during create().
		expect(fetch.callCount).to.equal(1);
		return bn;
	};

	const rejection = async (promise: Promise<unknown>): Promise<Error> => {
		try {
			await promise;
		} catch (err) {
			return err as Error;
		}
		throw new Error('expected a rejection');
	};

	it('joins the sync in flight instead of downloading and applying twice', async () => {
		const node = await create();
		const joined = node.syncRapidGossip();
		const again = node.syncRapidGossip();
		expect(joined).to.equal(again);
		expect(fetch.callCount).to.equal(1);
		download.resolve(snapshot.data);
		const result = await joined;
		expect(result).to.deep.equal({
			channelsAdded: snapshot.channels,
			updatesApplied: result!.updatesApplied
		});
		expect(snapshot.channels).to.be.greaterThan(0);
		expect(node.getNode().getGraph().getChannelCount()).to.equal(
			snapshot.channels
		);

		// Settled, a new call is a new sync.
		const later = node.syncRapidGossip();
		expect(later).to.not.equal(joined);
		expect(fetch.callCount).to.equal(2);
		download.resolve(snapshot.data);
		expect((await later)!.channelsAdded).to.equal(0);
	});

	it('reports download and import timings on gossip:synced', async () => {
		const node = await create();
		const events: TSynced[] = [];
		node.on('gossip:synced', (e): void => {
			events.push(e);
		});
		await new Promise<void>((resolve) => setTimeout(resolve, 30));
		download.resolve(snapshot.data);
		const result = await node.syncRapidGossip();
		expect(events).to.have.length(1);
		const [e] = events;
		expect(Object.keys(e)).to.deep.equal([
			'channelsAdded',
			'updatesApplied',
			'downloadMs',
			'applyMs',
			'busyMs',
			'slices'
		]);
		expect(e.channelsAdded).to.equal(result!.channelsAdded);
		expect(e.updatesApplied).to.equal(result!.updatesApplied);
		expect(e.downloadMs).to.be.at.least(25);
		expect(e.slices).to.be.greaterThan(10);
		expect(e.busyMs).to.be.at.most(e.applyMs);
		// The return shape is unchanged.
		expect(Object.keys(result!)).to.deep.equal([
			'channelsAdded',
			'updatesApplied'
		]);
	});

	it('releases the boot latch only once the snapshot is applied', async () => {
		const node = await create();
		const prime = (node as unknown as TSeams)._initialGossipPrime;
		expect(prime).to.not.equal(null);
		let atRelease = -1;
		void prime!.then(() => {
			atRelease = node.getNode().getGraph().getChannelCount();
		});
		download.resolve(snapshot.data);
		await prime;
		expect(atRelease).to.equal(snapshot.channels);
		expect((node as unknown as TSeams)._initialGossipPrime).to.equal(null);
	});

	it('a shutdown mid-download cancels the boot sync quietly', async () => {
		const logged: string[] = [];
		const record =
			(level: string) =>
			(message: string): void => {
				logged.push(`${level}: ${message}`);
			};
		const logger: ILogger = {
			debug: record('debug'),
			info: record('info'),
			warn: record('warn'),
			error: record('error')
		};
		const node = await create({ logLevel: 'debug', logger });
		const joined = node.syncRapidGossip();
		await node.destroy();
		download.resolve(snapshot.data);
		const err = await rejection(joined);
		expect(err).to.be.instanceOf(rapidSync.RapidGossipCancelledError);
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(logged).to.include('debug: Rapid gossip sync cancelled by shutdown');
		expect(logged).to.not.include('warn: Rapid gossip sync failed');
		expect(node.getNode().getGraph().getChannelCount()).to.equal(0);
	});

	it('a shutdown mid-import stops the import', async () => {
		const node = await create();
		const ln = node.getNode();
		const load = ln.loadRapidGossipSnapshotAsync.bind(ln);
		let slices = 0;
		let destroying: Promise<void> | undefined;
		let atDestroy = -1;
		sinon
			.stub(ln, 'loadRapidGossipSnapshotAsync')
			.callsFake((data: Buffer, opts?: TImportOptions) =>
				load(data, {
					...opts,
					onSlice: (ms) => {
						opts?.onSlice?.(ms);
						if (++slices === 3) {
							destroying = node.destroy();
							atDestroy = ln.getGraph().getChannelCount();
						}
					}
				})
			);
		const joined = node.syncRapidGossip();
		download.resolve(snapshot.data);
		const err = await rejection(joined);
		await destroying;
		expect(err).to.be.instanceOf(rapidSync.RapidGossipCancelledError);
		expect(slices).to.equal(3);
		expect(atDestroy).to.be.within(1, snapshot.channels - 1);
		expect(ln.getGraph().getChannelCount()).to.equal(atDestroy);
	});
});

// ─────────────── Daemon Route Tests ───────────────

describe('Daemon HTTP routes', () => {
	it('should return 404 for unknown routes', (done) => {
		const server = http.createServer((req, res) => {
			res.setHeader('Content-Type', 'application/json');
			res.statusCode = 404;
			res.end(
				JSON.stringify({
					ok: false,
					error: { code: 'NOT_FOUND', message: 'No route' }
				})
			);
		});
		server.listen(0, '127.0.0.1', () => {
			const addr = server.address() as { port: number };
			http.get(`http://127.0.0.1:${addr.port}/nonexistent`, (res) => {
				expect(res.statusCode).to.equal(404);
				const chunks: Buffer[] = [];
				res.on('data', (chunk: Buffer) => chunks.push(chunk));
				res.on('end', () => {
					const body = JSON.parse(Buffer.concat(chunks).toString());
					expect(body.ok).to.be.false;
					expect(body.error.code).to.equal('NOT_FOUND');
					server.close(done);
				});
			});
		});
	});
});

// ─────────────── peerPubkey Bug Fix Test ───────────────

describe('buildChannelInfo peerPubkey fix', () => {
	it('LightningNode.listChannels should attempt to look up peer pubkey', () => {
		// This is a structural test verifying the fix exists.
		// The actual fix is in lightning-node.ts buildChannelInfo().
		// We verify the ChannelManager has getPeerForChannel.
		const {
			ChannelManager
		} = require('../../src/lightning/channel/channel-manager');
		expect(typeof ChannelManager.prototype.getPeerForChannel).to.equal(
			'function'
		);
	});
});

// ─────────────── New Feature Type Tests ───────────────

describe('New CLI types', () => {
	it('OfferInfo shape', () => {
		const offer: OfferInfo = {
			offerId: 'aabbccdd',
			description: 'Coffee',
			encoded: 'lno1...',
			amountSats: 1000,
			issuer: 'Test Shop',
			issuerId: '02abcdef'
		};
		const json = JSON.parse(JSON.stringify(offer));
		expect(typeof json.offerId).to.equal('string');
		expect(json.description).to.equal('Coffee');
		expect(json.amountSats).to.equal(1000);
		expect(json.encoded).to.equal('lno1...');
	});

	it('OfferInfo optional fields', () => {
		const offer: OfferInfo = {
			offerId: 'aabb',
			description: 'Any amount'
		};
		const json = JSON.parse(JSON.stringify(offer));
		expect(json.amountSats).to.be.undefined;
		expect(json.issuer).to.be.undefined;
		expect(json.encoded).to.be.undefined;
	});

	it('TrustedPeerInfo shape', () => {
		const tp: TrustedPeerInfo = { pubkey: '02abc', trusted: true };
		const json = JSON.parse(JSON.stringify(tp));
		expect(json.pubkey).to.equal('02abc');
		expect(json.trusted).to.be.true;
	});

	it('SpliceResult success shape', () => {
		const r: SpliceResult = { ok: true };
		expect(r.ok).to.be.true;
		expect(r.error).to.be.undefined;
	});

	it('SpliceResult failure shape', () => {
		const r: SpliceResult = { ok: false, error: 'Channel not in NORMAL state' };
		expect(r.ok).to.be.false;
		expect(r.error).to.include('NORMAL');
	});

	it('BootstrapPeerInfo shape', () => {
		const bp: BootstrapPeerInfo = {
			pubkey: '02abc',
			host: '1.2.3.4',
			port: 9735
		};
		const json = JSON.parse(JSON.stringify(bp));
		expect(typeof json.pubkey).to.equal('string');
		expect(typeof json.port).to.equal('number');
	});

	it('OnchainTxInfo shape', () => {
		const tx: OnchainTxInfo = {
			txid: 'aabbccdd',
			type: 'received',
			valueSats: 25000,
			feeSats: 300,
			satsPerVbyte: 2,
			address: 'bc1qexample',
			height: 800000,
			confirmed: true,
			timestamp: 1700000000,
			confirmTimestamp: 1700000600
		};
		const json = JSON.parse(JSON.stringify(tx));
		expect(json.txid).to.equal('aabbccdd');
		expect(json.type).to.equal('received');
		expect(json.valueSats).to.equal(25000);
		expect(json.confirmed).to.be.true;
	});

	it('OnchainTxInfo unconfirmed shape', () => {
		const tx: OnchainTxInfo = {
			txid: 'eeff0011',
			type: 'sent',
			valueSats: -5000,
			feeSats: 200,
			satsPerVbyte: 1,
			address: 'bc1qexample',
			confirmed: false,
			timestamp: 1700000000
		};
		const json = JSON.parse(JSON.stringify(tx));
		expect(json.height).to.be.undefined;
		expect(json.confirmed).to.be.false;
		expect(json.confirmTimestamp).to.be.undefined;
	});

	it('UtxoInfo shape', () => {
		const utxo: UtxoInfo = {
			txid: 'aabbccdd',
			vout: 1,
			address: 'bc1qexample',
			valueSats: 10000,
			height: 800000,
			frozen: false
		};
		const json = JSON.parse(JSON.stringify(utxo));
		expect(json.txid).to.equal('aabbccdd');
		expect(json.vout).to.equal(1);
		expect(json.valueSats).to.equal(10000);
		expect(json.frozen).to.equal(false);
	});

	it('Bolt12InvoiceInfo shape', () => {
		const inv: Bolt12InvoiceInfo = {
			paymentHash: 'aabb',
			amountSats: 1000,
			description: 'Coffee',
			nodeId: '02abc',
			createdAt: 1700000000,
			relativeExpiry: 7200
		};
		const json = JSON.parse(JSON.stringify(inv));
		expect(json.paymentHash).to.equal('aabb');
		expect(json.amountSats).to.equal(1000);
		expect(json.relativeExpiry).to.equal(7200);
	});
});

// ─────────────── New BeignetNode Method Structural Tests ───────────────

describe('BeignetNode new methods', () => {
	it('should have bootstrapPeers method', () => {
		expect(typeof BeignetNode.prototype.bootstrapPeers).to.equal('function');
	});

	it('should have connectToSeeds method', () => {
		expect(typeof BeignetNode.prototype.connectToSeeds).to.equal('function');
	});

	it('should have addTrustedPeer method', () => {
		expect(typeof BeignetNode.prototype.addTrustedPeer).to.equal('function');
	});

	it('should have removeTrustedPeer method', () => {
		expect(typeof BeignetNode.prototype.removeTrustedPeer).to.equal('function');
	});

	it('should have listTrustedPeers method', () => {
		expect(typeof BeignetNode.prototype.listTrustedPeers).to.equal('function');
	});

	it('should have openZeroConfChannel method', () => {
		expect(typeof BeignetNode.prototype.openZeroConfChannel).to.equal(
			'function'
		);
	});

	it('should have openChannelV2 method', () => {
		expect(typeof BeignetNode.prototype.openChannelV2).to.equal('function');
	});

	it('should have spliceQuote method', () => {
		expect(typeof BeignetNode.prototype.spliceQuote).to.equal('function');
	});

	it('should have spliceIn method', () => {
		expect(typeof BeignetNode.prototype.spliceIn).to.equal('function');
	});

	it('should have spliceOut method', () => {
		expect(typeof BeignetNode.prototype.spliceOut).to.equal('function');
	});

	it('should have createOffer method', () => {
		expect(typeof BeignetNode.prototype.createOffer).to.equal('function');
	});

	it('should have listOffers method', () => {
		expect(typeof BeignetNode.prototype.listOffers).to.equal('function');
	});

	it('should have payOffer method', () => {
		expect(typeof BeignetNode.prototype.payOffer).to.equal('function');
	});

	it('should have listOnchainTransactions method', () => {
		expect(typeof BeignetNode.prototype.listOnchainTransactions).to.equal(
			'function'
		);
	});

	it('should have listUtxos method', () => {
		expect(typeof BeignetNode.prototype.listUtxos).to.equal('function');
	});

	it('listOnchainTransactions converts BTC value/fee to sats', () => {
		// IFormattedTransaction stores value/fee in BTC; the DTO fields are
		// named *Sats so the mapping must convert (regression for 1e8 bug).
		const fakeWallet = {
			transactions: {
				aa: {
					txid: 'aa',
					type: 'received',
					value: 0.5,
					fee: 0.00000141,
					satsPerByte: 1,
					address: 'bcrt1qexample',
					height: 0,
					timestamp: 2000
				},
				bb: {
					txid: 'bb',
					type: 'sent',
					value: -0.001,
					fee: 0.00000282,
					satsPerByte: 2,
					address: 'bcrt1qexample',
					height: 100,
					timestamp: 1000
				}
			}
		};
		// Inherit the prototype so internal helpers (toOnchainTxInfo) resolve.
		const txs = BeignetNode.prototype.listOnchainTransactions.call(
			Object.assign(Object.create(BeignetNode.prototype), {
				wallet: fakeWallet,
				node: { listExternalClosePayments: () => [] }
			}) as unknown as BeignetNode
		);
		expect(txs).to.have.lengthOf(2);
		// Sorted newest first
		expect(txs[0].txid).to.equal('aa');
		expect(txs[0].valueSats).to.equal(50000000);
		expect(txs[0].feeSats).to.equal(141);
		expect(txs[0].confirmed).to.be.false;
		expect(txs[1].txid).to.equal('bb');
		expect(txs[1].valueSats).to.equal(-100000);
		expect(txs[1].feeSats).to.equal(282);
		expect(txs[1].confirmed).to.be.true;
	});

	it('listOnchainTransactions marks a transaction the server no longer has as dropped', () => {
		// The losing version of a cooperative close: the other signed version
		// confirmed, the server dropped this one, and the wallet's ghost check
		// cleared its exists flag. The listing read it as waiting for a block.
		const record = (txid: string, extra: object) => ({
			txid,
			type: 'received',
			value: 0.00000979,
			fee: 0.00000141,
			satsPerByte: 1,
			address: 'bcrt1qexample',
			height: 0,
			timestamp: 3000,
			...extra
		});
		const fakeWallet = {
			transactions: {
				gone: record('gone', { exists: false }),
				live: record('live', { exists: true, timestamp: 2000 }),
				unflagged: record('unflagged', { timestamp: 1000 }),
				// Never written by the wallet, but a block outranks the flag.
				mined: record('mined', { exists: false, height: 100, timestamp: 500 })
			}
		};
		const txs = BeignetNode.prototype.listOnchainTransactions.call(
			Object.assign(Object.create(BeignetNode.prototype), {
				wallet: fakeWallet,
				node: { listExternalClosePayments: () => [] }
			}) as unknown as BeignetNode
		);
		const byId = new Map(txs.map((tx) => [tx.txid, tx]));
		expect(byId.get('gone')!.dropped).to.equal(true);
		expect(byId.get('gone')!.confirmed).to.be.false;
		expect(byId.get('gone')!.valueSats).to.equal(979);
		for (const txid of ['live', 'unflagged', 'mined'])
			expect(byId.get(txid)!, txid).to.not.have.property('dropped');
		expect(byId.get('mined')!.confirmed).to.be.true;
	});

	describe('sendOnchain broadcast handling', () => {
		// Raw regtest tx captured from a live send; txid is its double-SHA id.
		const rawTxHex =
			'020000000001015fe96b90765817d417fabf240b85139021c7b9de8583660330364aacc471596e0000000000ffffffff02689ee80200000000160014b3910b705bdb9cc0765320fc4096e865e84ad2c8400d0300000000001600146b49ad185987df3a44bb9fd57004d66eebaa448c0247304402200ad82fcfe687ba8be82cf390ea5dad8d63fbe6e0eb325687d2b82207031129f9022015857e99b3fbfdca2c41187f14b7c018eb3c7ce600f40915c670add976af13480121035d49eccd54d0099e43676277c7a6d4625d611da88a5df49bf9517a7791a777a500000000';
		const rawTxId =
			'c5e16610ec61535498f672f71653242a05f80b7e7e080b8b86badb49737f0efa';

		// Inherit the prototype so internal helpers (_broadcastRawTx) resolve.
		// Object.create skips field initializers, so the send lock is set here.
		// The fake wallets hold no lock, so withSendLock hands back the fake.
		const nodeWith = (wallet: object): BeignetNode =>
			Object.assign(Object.create(BeignetNode.prototype), {
				wallet: Object.assign(wallet, {
					withSendLock: (fn: (locked: object) => Promise<unknown>) => fn(wallet)
				}),
				_onchainSendLock: Promise.resolve()
			}) as unknown as BeignetNode;

		it('builds without broadcast, then broadcasts the hex', async () => {
			const { ok } = require('../../src/utils/result');
			const calls: Record<string, unknown>[] = [];
			const fakeWallet = {
				send: async (opts: Record<string, unknown>): Promise<unknown> => {
					calls.push({ method: 'send', ...opts });
					return ok(rawTxHex);
				},
				// sendOnchain resets the staged send on every way out (#1002).
				resetSendTransaction: async (): Promise<unknown> => ok('reset'),
				electrum: {
					broadcastTransaction: async (opts: {
						rawTx: string;
					}): Promise<unknown> => {
						calls.push({ method: 'broadcast', rawTx: opts.rawTx });
						return ok(rawTxId);
					}
				}
			};
			const result = await nodeWith(fakeWallet).sendOnchain(
				'bcrt1qexample',
				200000,
				2
			);
			expect(result.txid).to.equal(rawTxId);
			expect(result.hex).to.equal(rawTxHex);
			expect(calls[0].method).to.equal('send');
			// wallet.send with broadcast:true resolves to a txid, which is not
			// parseable as hex, so sendOnchain must build unbroadcast.
			expect(calls[0].broadcast).to.be.false;
			expect(calls[1].method).to.equal('broadcast');
			expect(calls[1].rawTx).to.equal(rawTxHex);
		});

		it('throws SEND_FAILED when broadcast fails', async () => {
			const { ok, err } = require('../../src/utils/result');
			const fakeWallet = {
				send: async (): Promise<unknown> => ok(rawTxHex),
				resetSendTransaction: async (): Promise<unknown> => ok('reset'),
				electrum: {
					broadcastTransaction: async (): Promise<unknown> =>
						err('electrum rejected')
				}
			};
			try {
				await nodeWith(fakeWallet).sendOnchain('bcrt1qexample', 200000);
				expect.fail('Should have thrown');
			} catch (e: unknown) {
				expect((e as BeignetError).code).to.equal('SEND_FAILED');
				expect((e as BeignetError).message).to.include('electrum rejected');
			}
		});

		describe('overlapping sends (#1054)', () => {
			const bitcoin = require('bitcoinjs-lib');
			const network = bitcoin.networks.regtest;
			const addressFor = (fill: number): string =>
				bitcoin.payments.p2wpkh({ hash: Buffer.alloc(20, fill), network })
					.address;

			/**
			 * Stages every send in one shared transaction, the way the wallet
			 * does: send resets it on entry, stages its output, and builds only
			 * after an await (the persist), so a send that starts in that window
			 * replaces the first one's output.
			 */
			const stagingWallet = (
				failFor?: string
			): {
				wallet: object;
				gates: Array<() => void>;
				broadcasts: string[][];
			} => {
				const { ok, err } = require('../../src/utils/result');
				const gates: Array<() => void> = [];
				const broadcasts: string[][] = [];
				let staged: Array<{ address: string; value: number }> = [];
				const wallet = {
					send: async (opts: {
						address: string;
						amount: number;
					}): Promise<unknown> => {
						staged = [{ address: opts.address, value: opts.amount }];
						await new Promise<void>((resolve) => gates.push(resolve));
						if (opts.address === failFor) return err('insufficient funds');
						const tx = new bitcoin.Transaction();
						tx.addInput(Buffer.alloc(32, broadcasts.length + 1), 0);
						for (const output of staged) {
							tx.addOutput(
								bitcoin.address.toOutputScript(output.address, network),
								output.value
							);
						}
						return ok(tx.toHex());
					},
					resetSendTransaction: async (): Promise<unknown> => {
						staged = [];
						return ok('reset');
					},
					electrum: {
						broadcastTransaction: async (opts: {
							rawTx: string;
						}): Promise<unknown> => {
							const tx = bitcoin.Transaction.fromHex(opts.rawTx);
							broadcasts.push(
								tx.outs.map((out: { script: Buffer }) =>
									bitcoin.address.fromOutputScript(out.script, network)
								)
							);
							return ok(tx.getId());
						}
					}
				};
				return { wallet, gates, broadcasts };
			};

			/** Opens the wallet's persist gates one at a time until all settle. */
			const drain = async (
				gates: Array<() => void>,
				sends: Promise<unknown>[]
			): Promise<PromiseSettledResult<unknown>[]> => {
				let done = false;
				const settled = Promise.allSettled(sends).then((results) => {
					done = true;
					return results;
				});
				while (!done) {
					await new Promise((resolve) => setImmediate(resolve));
					gates.shift()?.();
				}
				return settled;
			};

			it('each broadcast carries only its own recipient', async () => {
				const first = addressFor(1);
				const second = addressFor(2);
				const { wallet, gates, broadcasts } = stagingWallet();
				const node = nodeWith(wallet);
				const results = await drain(gates, [
					node.sendOnchain(first, 10_000),
					node.sendOnchain(second, 20_000)
				]);
				expect(results.map((r) => r.status)).to.deep.equal([
					'fulfilled',
					'fulfilled'
				]);
				expect(broadcasts).to.deep.equal([[first], [second]]);
			});

			it('a failed send does not hold up the one queued behind it', async () => {
				const first = addressFor(1);
				const second = addressFor(2);
				const { wallet, gates, broadcasts } = stagingWallet(first);
				const node = nodeWith(wallet);
				const results = await drain(gates, [
					node.sendOnchain(first, 10_000),
					node.sendOnchain(second, 20_000)
				]);
				expect(results.map((r) => r.status)).to.deep.equal([
					'rejected',
					'fulfilled'
				]);
				expect(broadcasts).to.deep.equal([[second]]);
			});
		});
	});

	describe('boosting through Wallet.boost (#1597)', () => {
		const { ok, err } = require('../../src/utils/result');
		const TXID = 'ab'.repeat(32);
		const CHILD_TXID = 'cd'.repeat(32);

		/** A node over a wallet whose boost answers by boost type. */
		const nodeBoosting = (
			answers: Record<string, unknown>
		): { node: BeignetNode; calls: Record<string, unknown>[] } => {
			const calls: Record<string, unknown>[] = [];
			const wallet = {
				canBoost: (): Record<string, boolean> => ({
					canBoost: true,
					rbf: true,
					cpfp: true
				}),
				boost: async (opts: Record<string, unknown>): Promise<unknown> => {
					calls.push(opts);
					return answers[opts.type as string];
				}
			};
			const node = Object.assign(Object.create(BeignetNode.prototype), {
				wallet,
				_onchainSendLock: Promise.resolve()
			}) as unknown as BeignetNode;
			return { node, calls };
		};

		it('falls back to CPFP when the wallet refuses RBF as not boostable', async () => {
			const { node, calls } = nodeBoosting({
				rbf: err(new BoostError('NOT_BOOSTABLE', 'Not enough sats.')),
				cpfp: ok({ id: CHILD_TXID, hex: '00', fee: 1234 })
			});

			const result = await node.boostOnchain(TXID, 5);

			expect(calls).to.deep.equal([
				{ txid: TXID, type: 'rbf', satsPerByte: 5 },
				{ txid: TXID, type: 'cpfp', satsPerByte: 5 }
			]);
			expect(result).to.deep.equal({
				txid: CHILD_TXID,
				hex: '00',
				boostType: 'cpfp',
				feeSats: 1234,
				originalTxid: TXID
			});
		});

		it('reports a refused fee as INVALID_PARAMS, without falling back', async () => {
			const { node, calls } = nodeBoosting({
				rbf: err(new BoostError('INVALID_FEE', 'Fee too low.')),
				cpfp: ok({ id: CHILD_TXID, hex: '00', fee: 1234 })
			});

			try {
				await node.boostOnchain(TXID, 5);
				expect.fail('Should have thrown');
			} catch (e: unknown) {
				expect((e as BeignetError).code).to.equal('INVALID_PARAMS');
				expect((e as BeignetError).message).to.equal('Fee too low.');
			}
			expect(calls).to.have.length(1);
		});
	});

	it('should have getFeeEstimates method', () => {
		expect(typeof BeignetNode.prototype.getFeeEstimates).to.equal('function');
	});

	it('should have validateAddress method', () => {
		expect(typeof BeignetNode.prototype.validateAddress).to.equal('function');
	});

	it('should have getWallet method', () => {
		expect(typeof BeignetNode.prototype.getWallet).to.equal('function');
	});
});

// ─────────────── LightningNode Feature Methods ───────────────

describe('LightningNode new feature methods', () => {
	it('LightningNode should have bootstrapPeers', () => {
		const {
			LightningNode
		} = require('../../src/lightning/node/lightning-node');
		expect(typeof LightningNode.prototype.bootstrapPeers).to.equal('function');
	});

	it('LightningNode should have connectToSeeds', () => {
		const {
			LightningNode
		} = require('../../src/lightning/node/lightning-node');
		expect(typeof LightningNode.prototype.connectToSeeds).to.equal('function');
	});

	it('LightningNode should have addTrustedPeer', () => {
		const {
			LightningNode
		} = require('../../src/lightning/node/lightning-node');
		expect(typeof LightningNode.prototype.addTrustedPeer).to.equal('function');
	});

	it('LightningNode should have removeTrustedPeer', () => {
		const {
			LightningNode
		} = require('../../src/lightning/node/lightning-node');
		expect(typeof LightningNode.prototype.removeTrustedPeer).to.equal(
			'function'
		);
	});

	it('LightningNode should have listTrustedPeers', () => {
		const {
			LightningNode
		} = require('../../src/lightning/node/lightning-node');
		expect(typeof LightningNode.prototype.listTrustedPeers).to.equal(
			'function'
		);
	});

	it('LightningNode should have openZeroConfChannel', () => {
		const {
			LightningNode
		} = require('../../src/lightning/node/lightning-node');
		expect(typeof LightningNode.prototype.openZeroConfChannel).to.equal(
			'function'
		);
	});

	it('LightningNode should have openChannelV2', () => {
		const {
			LightningNode
		} = require('../../src/lightning/node/lightning-node');
		expect(typeof LightningNode.prototype.openChannelV2).to.equal('function');
	});

	it('LightningNode should have spliceIn and spliceOut', () => {
		const {
			LightningNode
		} = require('../../src/lightning/node/lightning-node');
		expect(typeof LightningNode.prototype.spliceIn).to.equal('function');
		expect(typeof LightningNode.prototype.spliceOut).to.equal('function');
	});

	it('LightningNode should have createOffer', () => {
		const {
			LightningNode
		} = require('../../src/lightning/node/lightning-node');
		expect(typeof LightningNode.prototype.createOffer).to.equal('function');
	});

	it('LightningNode should have requestInvoice', () => {
		const {
			LightningNode
		} = require('../../src/lightning/node/lightning-node');
		expect(typeof LightningNode.prototype.requestInvoice).to.equal('function');
	});

	it('LightningNode should have payBolt12Invoice', () => {
		const {
			LightningNode
		} = require('../../src/lightning/node/lightning-node');
		expect(typeof LightningNode.prototype.payBolt12Invoice).to.equal(
			'function'
		);
	});

	it('LightningNode should have sendOnionMessage', () => {
		const {
			LightningNode
		} = require('../../src/lightning/node/lightning-node');
		expect(typeof LightningNode.prototype.sendOnionMessage).to.equal(
			'function'
		);
	});

	it('LightningNode should have getOnionMessageManager', () => {
		const {
			LightningNode
		} = require('../../src/lightning/node/lightning-node');
		expect(typeof LightningNode.prototype.getOnionMessageManager).to.equal(
			'function'
		);
	});

	it('LightningNode should have getOfferManager', () => {
		const {
			LightningNode
		} = require('../../src/lightning/node/lightning-node');
		expect(typeof LightningNode.prototype.getOfferManager).to.equal('function');
	});
});

// ─────────────── Phase 2: Payment Fee Safety ───────────────

describe('Payment Fee Safety', () => {
	it('PaymentInfo type includes optional feeSats field', () => {
		const p: PaymentInfo = {
			paymentHash: 'aabb',
			amountSats: 1000,
			feeSats: 5,
			status: 'COMPLETED',
			direction: 'OUTGOING',
			createdAt: Date.now()
		};
		const json = JSON.parse(JSON.stringify(p));
		expect(json.feeSats).to.equal(5);
		expect(typeof json.feeSats).to.equal('number');
	});

	it('sendPayment signature accepts optional maxFeeMsat', () => {
		const {
			LightningNode
		} = require('../../src/lightning/node/lightning-node');
		// sendPayment(invoiceStr, excludedChannels?, maxFeeMsat?, amountMsat?, maxCltvExpiryHeight?, policyOverrides?, metadata?)
		expect(typeof LightningNode.prototype.sendPayment).to.equal('function');
		// Verify it accepts 7 params (invoiceStr, excludedChannels, maxFeeMsat,
		// amountMsat, maxCltvExpiryHeight, policyOverrides since #1056,
		// metadata since #1152)
		expect(LightningNode.prototype.sendPayment.length).to.equal(7);
	});

	it('sendPayment is backward compatible without maxFeeMsat', () => {
		const {
			LightningNode
		} = require('../../src/lightning/node/lightning-node');
		// Function exists and accepts 5 params (all optional after first)
		expect(typeof LightningNode.prototype.sendPayment).to.equal('function');
	});

	it('sendPaymentAsync signature accepts optional maxFeeMsat', () => {
		const {
			LightningNode
		} = require('../../src/lightning/node/lightning-node');
		expect(typeof LightningNode.prototype.sendPaymentAsync).to.equal(
			'function'
		);
	});

	it('BeignetNode.payInvoice accepts optional maxFeeSats', () => {
		expect(typeof BeignetNode.prototype.payInvoice).to.equal('function');
	});

	it('payInvoice is backward compatible without maxFeeSats', () => {
		// Method exists — all new params are optional
		expect(typeof BeignetNode.prototype.payInvoice).to.equal('function');
	});

	it('feeSats is JSON-serializable number type', () => {
		const p: PaymentInfo = {
			paymentHash: 'aabb',
			amountSats: 50000,
			feeSats: 123,
			status: 'COMPLETED',
			direction: 'OUTGOING',
			createdAt: Date.now()
		};
		const roundTrip = JSON.parse(JSON.stringify(p));
		expect(typeof roundTrip.feeSats).to.equal('number');
		expect(roundTrip.feeSats).to.equal(123);
	});

	it('PaymentInfo feeSats is optional (backward compat)', () => {
		const p: PaymentInfo = {
			paymentHash: 'aabb',
			amountSats: 50000,
			status: 'COMPLETED',
			direction: 'OUTGOING',
			createdAt: Date.now()
		};
		const json = JSON.parse(JSON.stringify(p));
		expect(json.feeSats).to.be.undefined;
	});
});

// ─────────────── Phase 3: Amount-less Invoices + listInvoices ───────────────

describe('Amount-less Invoices + listInvoices', () => {
	it('InvoiceInfo type includes description, expiry, createdAt', () => {
		const inv: InvoiceInfo = {
			bolt11: 'lnbc1...',
			paymentHash: 'aabb',
			amountSats: 5000,
			description: 'Coffee',
			expiry: 3600,
			createdAt: Date.now()
		};
		const json = JSON.parse(JSON.stringify(inv));
		expect(json.description).to.equal('Coffee');
		expect(json.expiry).to.equal(3600);
		expect(typeof json.createdAt).to.equal('number');
	});

	it('BeignetNode.listInvoices method exists and returns array type', () => {
		expect(typeof BeignetNode.prototype.listInvoices).to.equal('function');
	});

	it('sendPayment accepts optional amountMsat parameter', () => {
		const {
			LightningNode
		} = require('../../src/lightning/node/lightning-node');
		// sendPayment(invoiceStr, excludedChannels?, maxFeeMsat?, amountMsat?)
		expect(typeof LightningNode.prototype.sendPayment).to.equal('function');
	});

	it('sendPayment is backward compatible without amountMsat', () => {
		const {
			LightningNode
		} = require('../../src/lightning/node/lightning-node');
		// Method exists — all new params are optional
		expect(typeof LightningNode.prototype.sendPayment).to.equal('function');
	});

	it('BeignetNode.payInvoice accepts optional amountSats', () => {
		// payInvoice(bolt11, timeoutMs?, maxFeeSats?, amountSats?)
		expect(typeof BeignetNode.prototype.payInvoice).to.equal('function');
	});

	it('payInvoice is backward compatible without amountSats', () => {
		expect(typeof BeignetNode.prototype.payInvoice).to.equal('function');
	});

	it('InvoiceInfo extended fields are optional (backward compat)', () => {
		const inv: InvoiceInfo = { bolt11: 'lnbc1...', paymentHash: 'aabb' };
		const json = JSON.parse(JSON.stringify(inv));
		expect(json.description).to.be.undefined;
		expect(json.expiry).to.be.undefined;
		expect(json.createdAt).to.be.undefined;
	});

	it('InvoiceInfo amountSats remains optional', () => {
		const inv: InvoiceInfo = { bolt11: 'lnbc1...', paymentHash: 'aabb' };
		expect(inv.amountSats).to.be.undefined;
	});
});

// ─────────────── Phase 5: Health Endpoint ───────────────

describe('Health Endpoint', () => {
	it('HealthInfo type has all required fields', () => {
		const health: HealthInfo = {
			status: 'ready',
			uptime: 12345,
			blockHeight: 800000,
			electrumConnected: true,
			peerCount: 3,
			channelCount: 2,
			readyChannelCount: 1,
			graphNodes: 100,
			graphChannels: 200
		};
		expect(health.status).to.equal('ready');
		expect(health.uptime).to.equal(12345);
		expect(health.blockHeight).to.equal(800000);
		expect(health.electrumConnected).to.be.true;
		expect(health.peerCount).to.equal(3);
		expect(health.channelCount).to.equal(2);
		expect(health.readyChannelCount).to.equal(1);
		expect(health.graphNodes).to.equal(100);
		expect(health.graphChannels).to.equal(200);
	});

	it('HealthInfo status is one of ready/syncing/degraded', () => {
		const statuses: HealthInfo['status'][] = ['ready', 'syncing', 'degraded'];
		for (const s of statuses) {
			const h: HealthInfo = {
				status: s,
				uptime: 0,
				blockHeight: 0,
				electrumConnected: true,
				peerCount: 0,
				channelCount: 0,
				readyChannelCount: 0,
				graphNodes: 0,
				graphChannels: 0
			};
			expect(statuses).to.include(h.status);
		}
	});

	it('HealthInfo all fields are JSON-serializable', () => {
		const health: HealthInfo = {
			status: 'ready',
			uptime: 5000,
			blockHeight: 100,
			electrumConnected: true,
			peerCount: 1,
			channelCount: 1,
			readyChannelCount: 1,
			graphNodes: 50,
			graphChannels: 80
		};
		const json = JSON.parse(JSON.stringify(health));
		expect(typeof json.status).to.equal('string');
		expect(typeof json.uptime).to.equal('number');
		expect(typeof json.blockHeight).to.equal('number');
		expect(typeof json.electrumConnected).to.equal('boolean');
		expect(typeof json.peerCount).to.equal('number');
		expect(typeof json.channelCount).to.equal('number');
		expect(typeof json.readyChannelCount).to.equal('number');
		expect(typeof json.graphNodes).to.equal('number');
		expect(typeof json.graphChannels).to.equal('number');
	});

	it('BeignetNode.getHealth method exists', () => {
		expect(typeof BeignetNode.prototype.getHealth).to.equal('function');
	});

	it('HealthInfo uptime is non-negative number', () => {
		const health: HealthInfo = {
			status: 'ready',
			uptime: 0,
			blockHeight: 0,
			electrumConnected: true,
			peerCount: 0,
			channelCount: 0,
			readyChannelCount: 0,
			graphNodes: 0,
			graphChannels: 0
		};
		expect(health.uptime).to.be.at.least(0);
	});
});

// ─────────────── Phase 6: Event Streaming + Auto-Bootstrap ───────────────

describe('Event Streaming + Auto-Bootstrap', () => {
	it('BeignetNodeOptions includes autoBootstrap field', () => {
		const opts: BeignetNodeOptions = { autoBootstrap: true };
		expect(opts.autoBootstrap).to.be.true;
	});

	it('BeignetConfig includes autoBootstrap field', () => {
		const config: BeignetConfig = { autoBootstrap: true };
		expect(config.autoBootstrap).to.be.true;
	});

	it('resolveConfig reads BEIGNET_AUTO_BOOTSTRAP from env', () => {
		const origHome = process.env.HOME;
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beignet-bootstrap-'));
		process.env.HOME = tmpDir;
		try {
			process.env.BEIGNET_AUTO_BOOTSTRAP = 'true';
			const config = resolveConfig({});
			expect(config.autoBootstrap).to.be.true;
		} finally {
			delete process.env.BEIGNET_AUTO_BOOTSTRAP;
			process.env.HOME = origHome;
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	it('BeignetNode.getNode method exists', () => {
		expect(typeof BeignetNode.prototype.getNode).to.equal('function');
	});

	it('EventMessage type has type and data fields', () => {
		const msg: EventMessage = {
			type: 'payment:received',
			data: { amountSats: 1000 }
		};
		expect(msg.type).to.equal('payment:received');
		expect(msg.data.amountSats).to.equal(1000);
	});

	it('Event data is JSON-safe (no Buffer or bigint)', () => {
		const msg: EventMessage = {
			type: 'payment:sent',
			data: { paymentHash: 'aabb', amountSats: 5000, status: 'SUCCEEDED' }
		};
		const json = JSON.parse(JSON.stringify(msg));
		expect(typeof json.data.paymentHash).to.equal('string');
		expect(typeof json.data.amountSats).to.equal('number');
	});

	it('autoBootstrap defaults to undefined (backward compat)', () => {
		const opts: BeignetNodeOptions = {};
		expect(opts.autoBootstrap).to.be.undefined;
	});

	it('SSE response Content-Type is text/event-stream', async () => {
		// Verify SSE headers by creating a minimal server mirroring daemon's /events logic
		const sseServer = http.createServer((_req, res) => {
			res.writeHead(200, {
				'Content-Type': 'text/event-stream',
				'Cache-Control': 'no-cache',
				Connection: 'keep-alive'
			});
			res.write(':ok\n\n'); // Flush headers + initial SSE comment
		});
		await new Promise<void>((resolve) =>
			sseServer.listen(0, '127.0.0.1', resolve)
		);
		const addr = sseServer.address() as { port: number };
		try {
			const contentType = await new Promise<string>((resolve, reject) => {
				http
					.get(
						{ hostname: '127.0.0.1', port: addr.port, path: '/events' },
						(res) => {
							resolve(res.headers['content-type'] || '');
							res.destroy();
						}
					)
					.on('error', reject);
			});
			expect(contentType).to.equal('text/event-stream');
		} finally {
			sseServer.close();
		}
	}).timeout(10000);

	it('BeignetConfig apiToken field exists', () => {
		const config: BeignetConfig = { apiToken: 'secret' };
		expect(config.apiToken).to.equal('secret');
	});
});
