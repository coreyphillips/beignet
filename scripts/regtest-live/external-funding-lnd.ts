/**
 * One provider-opened channel to an unmodified LND receiver. Run with
 * npx ts-node scripts/regtest-live/external-funding-lnd.ts --run
 * Requires bitcoind, bitcoin-cli, lnd and lncli on PATH. Uses fresh regtest data.
 * The harness controls both wallets and sees both nodes. It proves
 * interoperability. A remote payer needs independent recipient evidence.
 */
import assert from 'node:assert/strict';
import { ChildProcess, execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { Transaction } from 'bitcoinjs-lib';
import { getPerCommitmentPoint } from '../../src/lightning/channel/channel-helpers';
import {
	buildLocalCommitment,
	signRemoteCommitment
} from '../../src/lightning/channel/commitment-builder';
import { createFundingScript } from '../../src/lightning/script/funding';
import { LndRestClient } from '../../tests/lightning/interop/lnd-client';
import {
	createInteropNode,
	waitForEvent
} from '../../tests/lightning/interop/shared-helpers';

const host = '127.0.0.1';
const execute = promisify(execFile);
const balance = 100_000;
const capacity = 150_000;
const fee = 1_000;

async function freePort(): Promise<number> {
	const server = createServer();
	server.listen(0, host);
	await once(server, 'listening');
	const address = server.address();
	assert(address && typeof address !== 'string');
	await new Promise<void>((resolve) => server.close(() => resolve()));
	return address.port;
}

async function waitFor<T>(
	name: string,
	read: () => Promise<T | undefined>
): Promise<T> {
	const deadline = Date.now() + 30_000;
	while (Date.now() < deadline) {
		const value = await read();
		if (value !== undefined) return value;
		await sleep(250);
	}
	throw new Error('Timed out waiting for ' + name);
}

async function stop(child: ChildProcess): Promise<void> {
	if (!child.pid || child.exitCode !== null || child.signalCode !== null)
		return;
	const exit = once(child, 'exit');
	child.kill('SIGTERM');
	const force = setTimeout(() => child.kill('SIGKILL'), 5000);
	try {
		await exit;
	} finally {
		clearTimeout(force);
	}
}

/** A local test can independently inspect the recipient before either wallet
 * signs, then again before the first payment. Only the test node's read-only
 * connection belongs here. Never send it to the opening peer. */
type OpeningObserver = (event: {
	phase: 'pending' | 'active';
	lnd: { host: string; port: number; ca: Buffer; macaroonHex: string };
	recipient: string;
	provider: string;
	point: string;
	evidence: {
		fundingHex: string;
		providerFundingKey: string;
		commitmentHex: string;
		fundingSignedHex: string;
	};
}) => Promise<void>;

export async function runExternalFundingRegtest(
	observe?: OpeningObserver
): Promise<void> {
	const root = mkdtempSync(join(tmpdir(), 'beignet-lnd-open-'));
	const chain = join(root, 'core');
	const receiver = join(root, 'receiver');
	const children: ChildProcess[] = [];
	const interrupt = (): void => {
		for (const child of children) child.kill('SIGTERM');
	};
	process.once('SIGTERM', interrupt);
	process.once('SIGINT', interrupt);
	const provider = createInteropNode();
	function start(command: string, args: string[]): void {
		const child = spawn(command, args, {
			stdio: ['ignore', 'ignore', 'inherit']
		});
		child.on('error', (err) => console.error(err.message));
		children.push(child);
	}

	try {
		mkdirSync(chain);
		mkdirSync(receiver);
		const corePort = await freePort();
		const coreArgs = ['-regtest', '-datadir=' + chain, '-rpcport=' + corePort];

		start('bitcoind', [
			...coreArgs,
			'-server',
			'-listen=0',
			'-connect=0',
			'-dnsseed=0',
			'-discover=0',
			'-fallbackfee=0.00002',
			'-txindex=1'
		]);
		const rpc = async <T>(...args: string[]): Promise<T> => {
			const { stdout } = await execute('bitcoin-cli', [...coreArgs, ...args], {
				timeout: 30_000
			});
			const raw = stdout.trim();
			try {
				return JSON.parse(raw);
			} catch {
				return raw as T;
			}
		};
		const info = await rpc<{ chain: string }>(
			'-rpcwait',
			'-rpcwaittimeout=20',
			'getblockchaininfo'
		);
		assert.equal(info.chain, 'regtest');
		for (const wallet of ['miner', 'payer', 'provider'])
			await rpc('createwallet', wallet);
		const mineTo = await rpc<string>('-rpcwallet=miner', 'getnewaddress');
		const mine = (count: number): Promise<unknown> =>
			rpc('generatetoaddress', String(count), mineTo);
		await mine(101);
		const seed = async (wallet: string, sats: number): Promise<void> => {
			const address = await rpc<string>(
				'-rpcwallet=' + wallet,
				'getnewaddress',
				'',
				'bech32'
			);
			await rpc(
				'-rpcwallet=miner',
				'sendtoaddress',
				address,
				(sats / 1e8).toFixed(8)
			);
		};
		await seed('payer', balance + fee);
		await seed('provider', capacity - balance);
		await mine(6);

		const rest = await freePort();
		const peer = await freePort();
		const grpc = await freePort();
		start('lnd', [
			'--lnddir=' + receiver,
			'--bitcoin.regtest',
			'--bitcoin.node=bitcoind',
			'--bitcoind.rpchost=' + host + ':' + corePort,
			'--bitcoind.rpccookie=' + join(chain, 'regtest/.cookie'),
			'--bitcoind.rpcpolling',
			'--bitcoind.blockpollinginterval=250ms',
			'--noseedbackup',
			'--nobootstrap',
			'--listen=' + host + ':' + peer,
			'--restlisten=' + host + ':' + rest,
			'--rpclisten=' + host + ':' + grpc
		]);
		const lnd = await waitFor('LND sync', async () => {
			try {
				const token = readFileSync(
					join(receiver, 'data/chain/bitcoin/regtest/readonly.macaroon')
				);
				const client = new LndRestClient(host, rest, token.toString('hex'));
				if ((await client.getInfo()).synced_to_chain) return client;
			} catch {
				/* LND is still creating its wallet or starting REST. */
			}
			return undefined;
		});
		const recipient = (await lnd.getInfo()).identity_pubkey;
		// The link can become active before LND has processed the last
		// block in a batch. Wait for chain sync independently of readiness.
		const waitForTip = async (): Promise<void> => {
			const height = await rpc<number>('getblockcount');
			await waitFor('LND at the Bitcoin Core tip', async () => {
				const current = await lnd.getInfo();
				return current.synced_to_chain && current.block_height === height
					? current
					: undefined;
			});
		};
		await waitForTip();
		provider.on('node:error', (e) => console.error(e.code, e.message));
		await provider.connectPeer(recipient, host, peer);
		const manager = provider.getChannelManager();
		const accepted = waitForEvent(manager, 'channel:accepted');
		const channel = provider.openChannel(
			recipient,
			BigInt(capacity),
			BigInt(balance) * 1000n
		);
		assert.equal((await accepted)[0], channel);
		const state = channel.getFullState();
		assert(state.remoteBasepoints && state.remoteCurrentPerCommitmentPoint);
		const script = createFundingScript(
			state.localBasepoints.fundingPubkey,
			state.remoteBasepoints.fundingPubkey
		).p2wshOutput;
		const tx = new Transaction();
		tx.version = 2;
		for (const wallet of ['payer', 'provider']) {
			const coins = await rpc<
				Array<{ txid: string; vout: number; amount: number }>
			>('-rpcwallet=' + wallet, 'listunspent');
			assert.equal(coins.length, 1);
			assert.equal(
				Math.round(coins[0].amount * 1e8),
				wallet === 'payer' ? balance + fee : capacity - balance
			);
			tx.addInput(Buffer.from(coins[0].txid, 'hex').reverse(), coins[0].vout);
		}
		tx.addOutput(script, capacity);
		const txid = tx.getHash();
		const point = tx.getId() + ':0';
		channel.setFundingOutpoint(txid, 0);
		const signer = channel.getSigner();
		assert(signer);
		const { signature } = signRemoteCommitment(
			state,
			signer,
			state.remoteCurrentPerCommitmentPoint
		);
		const authorized = waitForEvent(manager, 'funding:authorized');
		const channelId = provider.createFunding(channel, txid, 0, signature);
		assert(channelId);
		assert.deepEqual((await authorized)[0], txid);
		const pending = await waitFor(
			'pending channel',
			async () =>
				(await lnd.pendingChannels()).pending_open_channels.find(
					(row) => row.channel.channel_point === point
				)?.channel
		);
		assert.equal(pending.remote_node_pub, provider.getNodeId());
		assert.equal(pending.local_balance, String(balance));
		assert.equal(pending.capacity, String(capacity));
		assert.deepEqual(await rpc('getrawmempool'), []);

		// This evidence contains the recipient's signature on the provider
		// commitment. The provider never hands out its own signature.
		const first = getPerCommitmentPoint(state.localPerCommitmentSeed, 0n);
		const commitment = buildLocalCommitment(state, first, 0n);
		const sig = channel.getFullState().remoteCommitmentSignature;
		assert(sig);
		const inspect = async (phase: 'pending' | 'active'): Promise<void> => {
			if (!observe) return;
			await observe({
				phase,
				recipient,
				provider: provider.getNodeId(),
				point,
				lnd: {
					host,
					port: rest,
					ca: readFileSync(join(receiver, 'tls.cert')),
					macaroonHex: readFileSync(
						join(receiver, 'data/chain/bitcoin/regtest/readonly.macaroon')
					).toString('hex')
				},
				evidence: {
					fundingHex: tx.toHex(),
					providerFundingKey:
						state.localBasepoints.fundingPubkey.toString('hex'),
					commitmentHex: commitment.result.tx.toHex(),
					fundingSignedHex: sig.toString('hex')
				}
			});
		};
		await inspect('pending');

		// Both wallets sign only after the peer commitments are in place.
		const sign = (
			wallet: string,
			hex: string
		): Promise<{ hex: string; complete: boolean }> =>
			rpc<{ hex: string; complete: boolean }>(
				'-rpcwallet=' + wallet,
				'signrawtransactionwithwallet',
				hex
			);
		const partial = await sign('provider', tx.toHex());
		assert.equal(partial.complete, false);
		const providerTx = Transaction.fromHex(partial.hex);
		assert.equal(providerTx.getId(), tx.getId());
		assert.equal(providerTx.ins[0].witness.length, 0);
		assert(providerTx.ins[1].witness.length > 0);
		const signed = await sign('payer', partial.hex);
		assert(signed.complete);
		assert.equal(Transaction.fromHex(signed.hex).getId(), tx.getId());
		assert.equal(await rpc('sendrawtransaction', signed.hex), tx.getId());
		assert.deepEqual(await rpc('getrawmempool'), [tx.getId()]);
		await mine(6);
		const output = await rpc<{
			confirmations: number;
			scriptPubKey: { hex: string };
		}>('gettxout', tx.getId(), '0');
		assert.equal(output.confirmations, 6);
		assert.equal(output.scriptPubKey.hex, script.toString('hex'));
		provider.handleFundingConfirmed(channelId);
		const active = await waitFor('active channel', async () =>
			(await lnd.listChannels()).channels.find(
				(row) => row.active && row.channel_point === point
			)
		);
		assert.equal(active.remote_pubkey, provider.getNodeId());
		assert.equal(active.capacity, String(capacity));
		assert.equal(active.local_balance, String(balance));
		await waitForTip();
		await inspect('active');
		const lncli = async (...args: string[]): Promise<string> => {
			const { stdout } = await execute(
				'lncli',
				[
					'--network=regtest',
					'--lnddir=' + receiver,
					'--rpcserver=' + host + ':' + grpc,
					'--tlscertpath=' + join(receiver, 'tls.cert'),
					'--macaroonpath=' +
						join(receiver, 'data/chain/bitcoin/regtest/admin.macaroon'),
					...args
				],
				{ timeout: 30000, env: { HOME: root, PATH: process.env.PATH } }
			);
			return stdout;
		};
		// LND can expose an active link before its router has installed the
		// channel. Only retry the read. Submit the invoice exactly once.
		await waitFor('a direct route back to the provider', async () => {
			try {
				const response = await lncli(
					'queryroutes',
					provider.getNodeId(),
					'1000'
				);
				const routes = JSON.parse(response).routes;
				if (
					routes[0]?.hops.length === 1 &&
					routes[0].hops[0].chan_id === active.chan_id
				)
					return true;
			} catch (err) {
				if (
					!/unable to find a path|no route|insufficient local balance|insufficient balance|no path|unable to route/i.test(
						String(err)
					)
				)
					throw err;
			}
			return undefined;
		});
		const invoice = provider.createInvoice({
			amountMsat: 1_000_000n,
			description: 'regtest spend'
		});
		const stdout = await lncli(
			'payinvoice',
			'--force',
			'--json',
			'--timeout=20s',
			invoice.bolt11
		).catch((err) => {
			if (err.stdout) console.error('Payment response', err.stdout);
			throw err;
		});
		const payment = JSON.parse(stdout);
		assert.equal(payment.status, 'SUCCEEDED');
		assert.equal(payment.value_sat, '1000');
		assert.equal(payment.payment_hash, invoice.paymentHash.toString('hex'));
		assert.equal(
			(await lnd.listChannels()).channels[0].local_balance,
			String(balance - 1000)
		);
		console.log({
			point,
			capacity,
			balance,
			fee,
			confirmations: output.confirmations,
			spentSat: 1000
		});
	} finally {
		process.off('SIGTERM', interrupt);
		process.off('SIGINT', interrupt);
		provider.destroy();
		for (const child of children.reverse()) await stop(child);
		rmSync(root, { recursive: true, force: true });
	}
}

if (require.main === module) {
	assert(
		process.argv.includes('--run'),
		'Pass --run to start disposable regtest nodes'
	);
	runExternalFundingRegtest().catch((error) => {
		console.error(error);
		process.exitCode = 1;
	});
}
