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
import {
	address as bitcoinAddress,
	networks,
	Transaction
} from 'bitcoinjs-lib';
import { getPerCommitmentPoint } from '../../src/lightning/channel/channel-helpers';
import {
	buildLocalCommitment,
	signRemoteCommitment
} from '../../src/lightning/channel/commitment-builder';
import { createFundingScript } from '../../src/lightning/script/funding';
import {
	replaceCancellation,
	exerciseConflict,
	walletFixture,
	IConflictOptions
} from './lnd-funding-chain';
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
interface IOpening {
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
}

interface IOwnerSession extends IOpening {
	payerPoint: string;
	receiverCommitmentPoint: string;
	providerSignedHex: string;
	core: { rpc<T>(method: string, params?: unknown[]): Promise<T> };
}

interface IProposal {
	tx: Transaction;
	channelId: Buffer;
	offer: Omit<IOwnerSession, 'core'>;
}

type OpeningObserver = (event: IOpening) => Promise<void>;

/** Local test hooks. Keep the wallet RPC and LND credentials on the payer's side. */
interface IRegtestOptions extends IConflictOptions {
	recoverOffline?: boolean;
	/** Require proof that the simulated owner stopped before submitting. */
	expectUnpublished?: boolean;
	/** Audit the payer boundary independently of the competing owner processes. */
	expectedPayerCalls?: readonly ('claim' | 'persist' | 'sign' | 'publish')[];
	/** Unload and reload the disposable payer wallet after an interruption. */
	checkPersistentLock?: boolean;
	beforeCancellation?: () => Promise<void>;
	onFundingSpent?: (closeId: string) => Promise<void>;
	delay?: 'before-expiry' | 'after-expiry';
	reorgCancellation?: boolean;
	onDelay?: (
		stage: 'warning' | 'canceled' | 'confirmed' | 'reorged'
	) => Promise<void>;
	/** Runs only after confirmed late funding and a local cancellation record. */
	recoverCanceled?: (wallet: {
		destination: string;
		signPsbt: (psbt: string) => Promise<string>;
	}) => Promise<{
		closeHex: string;
		sweepHex: string;
		delay: number;
	}>;
	/** Negotiate two pending channels spending the same payer coin. */
	competingOpening?: boolean;
	selfFund?: (
		session: IOwnerSession,
		competing?: IOwnerSession
	) => Promise<string | null>;
}

async function assertWalletCoin(
	lncli: (...args: string[]) => Promise<string>,
	sweep: Transaction
): Promise<void> {
	await waitFor('confirmed sweep coin in the LND wallet', async () => {
		const coins = JSON.parse(await lncli('listunspent', '1')).utxos;
		return coins.find(
			(coin: { outpoint: string; amount_sat: number; confirmations: number }) =>
				coin.outpoint === sweep.getId() + ':0' &&
				coin.confirmations >= 1 &&
				coin.amount_sat === sweep.outs[0].value
		);
	});
}

// Follow the exact channel output through LND's local commitment and
// delayed sweep. A wallet balance increase alone could be unrelated.
async function assertOfflineRecovery({
	lnd,
	point,
	txid,
	rpc,
	lncli,
	mine,
	waitForTip,
	onFundingSpent
}: {
	lnd: LndRestClient;
	point: string;
	txid: Buffer;
	rpc: <T>(...args: string[]) => Promise<T>;
	lncli: (...args: string[]) => Promise<string>;
	mine: (count: number) => Promise<unknown>;
	waitForTip: () => Promise<void>;
	onFundingSpent?: IRegtestOptions['onFundingSpent'];
}): Promise<void> {
	await waitForTip();
	await waitFor('confirmed channel without the opener', async () =>
		(await lnd.listChannels()).channels.find(
			(row) =>
				row.channel_point === point &&
				!row.active &&
				row.local_balance === String(balance)
		)
	);
	assert.equal((await lnd.walletBalance()).confirmed_balance, '0');
	const { closing_txid: closeId } = JSON.parse(
		await lncli('closechannel', '--force', '--chan_point=' + point)
	);
	const readTx = async (id: string): Promise<Transaction> =>
		Transaction.fromHex(await rpc<string>('getrawtransaction', id));
	const close = await readTx(closeId);
	assert.equal(close.ins.length, 1);
	assert(close.ins[0].hash.equals(txid));
	assert.equal(close.ins[0].index, 0);
	const index = close.outs.findIndex((out) => out.value === balance);
	assert(index >= 0);
	// Stock LND waits for multiple confirmations before resolving the close.
	await mine(6);
	assert.equal(
		(await rpc<{ confirmations: number }>('gettxout', closeId, String(index)))
			.confirmations,
		6
	);
	await waitForTip();
	await onFundingSpent?.(closeId);
	const maturity = await waitFor('delayed output maturity height', async () => {
		const { pending_force_closing_channels: rows } = JSON.parse(
			await lncli('pendingchannels')
		);
		const height = rows.find(
			(row: { closing_txid: string }) => row.closing_txid === closeId
		)?.maturity_height;
		return height > 0 ? Number(height) : undefined;
	});
	const blocks = maturity - (await rpc<number>('getblockcount'));
	assert(blocks > 0 && blocks <= 2016);
	await mine(blocks);
	await waitForTip();
	const sweep = await waitFor('LND sweep of the local balance', async () => {
		for (const id of await rpc<string[]>('getrawmempool')) {
			const candidate = await readTx(id);
			if (
				candidate.ins.some(
					(input) => input.hash.equals(close.getHash()) && input.index === index
				)
			)
				return candidate;
		}
		return undefined;
	});
	await mine(1);
	await waitForTip();
	assert.equal(sweep.outs.length, 1);
	const recoveredSat = sweep.outs[0].value;
	assert.equal(sweep.ins.length, 1);
	const sweepFeeSat = balance - recoveredSat;
	assert(sweepFeeSat > 0 && sweepFeeSat <= 1000);
	await assertWalletCoin(lncli, sweep);
	assert.equal((await lnd.listPeers()).peers.length, 0);
	console.log({
		point,
		capacity,
		balance,
		fee,
		closeId,
		blocks,
		sweepFeeSat,
		recoveredSat
	});
}

export async function runExternalFundingRegtest(
	observe?: OpeningObserver,
	options: IRegtestOptions = {}
): Promise<void> {
	if (options.expectedPayerCalls) assert(options.selfFund);
	if (options.checkPersistentLock) assert(options.expectUnpublished);
	if (options.competingOpening)
		assert(options.expectUnpublished && options.recoverOffline);
	assert(!(options.conflict && options.delay), 'Select one chain scenario');
	assert(!options.reorgCancellation || options.delay === 'after-expiry');
	if (options.expectUnpublished) {
		assert(options.selfFund && !options.delay && !options.conflict);
	}
	const offline =
		options.recoverOffline || !!options.delay || !!options.conflict;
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
	const competitor = options.competingOpening
		? createInteropNode(43)
		: undefined;
	let providerStopped = false;
	function start(command: string, args: string[]): ChildProcess {
		const child = spawn(command, args, {
			stdio: ['ignore', 'ignore', 'inherit']
		});
		child.on('error', (err) => console.error(err.message));
		children.push(child);
		return child;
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
			// bitcoin-cli prints nothing for a JSON null (e.g. a spent output).
			if (!raw) return null as T;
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
		if (competitor) {
			await rpc('createwallet', 'competitor');
			await seed('competitor', capacity - balance);
		}
		await mine(6);

		const rest = await freePort();
		const peer = await freePort();
		const grpc = await freePort();
		const startLnd = (): ChildProcess =>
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
		let receiverProcess = startLnd();
		const connectLnd = (): Promise<LndRestClient> =>
			waitFor('LND sync', async () => {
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
		let lnd = await connectLnd();
		const recipient = (await lnd.getInfo()).identity_pubkey;
		const testWallet = (): LndRestClient =>
			new LndRestClient(
				host,
				rest,
				readFileSync(
					join(receiver, 'data/chain/bitcoin/regtest/admin.macaroon')
				).toString('hex')
			);
		if (offline) {
			// Only the test setup advances indices. A reviewer must find each
			// key independently without changing the receiving wallet.
			const admin = testWallet();
			for (const family of [0, 3, 3]) await admin.advanceKeyFamily(family);
		}
		// The link can become active before LND has processed the last
		// block in a batch. Wait for chain sync independently of readiness.
		const waitForTip = async (): Promise<void> => {
			const tip = await rpc<string>('getbestblockhash');
			await waitFor('LND at the Bitcoin Core tip', async () => {
				const current = await lnd.getInfo();
				return current.synced_to_chain && current.block_hash === tip
					? current
					: undefined;
			});
		};
		const restartReceiver = async (): Promise<void> => {
			await stop(receiverProcess);
			receiverProcess = startLnd();
			lnd = await connectLnd();
			await waitForTip();
			assert.equal((await lnd.getInfo()).identity_pubkey, recipient);
			assert.equal((await lnd.listPeers()).peers.length, 0);
		};
		await waitForTip();
		const sign = (
			wallet: string,
			hex: string
		): Promise<{ hex: string; complete: boolean }> =>
			rpc<{ hex: string; complete: boolean }>(
				'-rpcwallet=' + wallet,
				'signrawtransactionwithwallet',
				hex
			);
		const prepare = async (
			opener: ReturnType<typeof createInteropNode>,
			contribution: string
		): Promise<IProposal> => {
			opener.on('node:error', (e) => console.error(e.code, e.message));
			await opener.connectPeer(recipient, host, peer);
			const manager = opener.getChannelManager();
			const accepted = waitForEvent(manager, 'channel:accepted');
			const channel = opener.openChannel(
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
			const funding = new Transaction();
			funding.version = 2;
			let payerPoint = '';
			for (const wallet of ['payer', contribution]) {
				const coins = await rpc<
					Array<{ txid: string; vout: number; amount: number }>
				>('-rpcwallet=' + wallet, 'listunspent');
				assert.equal(coins.length, 1);
				assert.equal(
					Math.round(coins[0].amount * 1e8),
					wallet === 'payer' ? balance + fee : capacity - balance
				);
				if (wallet === 'payer')
					payerPoint = coins[0].txid + ':' + coins[0].vout;
				funding.addInput(
					Buffer.from(coins[0].txid, 'hex').reverse(),
					coins[0].vout
				);
			}
			funding.addOutput(script, capacity);
			const fundingHash = funding.getHash();
			const outpoint = funding.getId() + ':0';
			channel.setFundingOutpoint(fundingHash, 0);
			const signer = channel.getSigner();
			assert(signer);
			const { signature } = signRemoteCommitment(
				state,
				signer,
				state.remoteCurrentPerCommitmentPoint
			);
			const authorized = waitForEvent(manager, 'funding:authorized');
			const id = opener.createFunding(channel, fundingHash, 0, signature);
			assert(id);
			assert.deepEqual((await authorized)[0], fundingHash);
			const pending = await waitFor(
				'pending channel',
				async () =>
					(await lnd.pendingChannels()).pending_open_channels.find(
						(row) => row.channel.channel_point === outpoint
					)?.channel
			);
			assert.equal(pending.remote_node_pub, opener.getNodeId());
			assert.equal(pending.local_balance, String(balance));
			assert.equal(pending.capacity, String(capacity));
			assert.deepEqual(await rpc('getrawmempool'), []);

			// This evidence contains the recipient's signature on the provider
			// commitment. The provider never hands out its own signature.
			const first = getPerCommitmentPoint(state.localPerCommitmentSeed, 0n);
			const commitment = buildLocalCommitment(state, first, 0n);
			const sig = channel.getFullState().remoteCommitmentSignature;
			assert(sig);
			const providerId = opener.getNodeId();
			const opening: IOpening = {
				phase: 'pending',
				recipient,
				provider: providerId,
				point: outpoint,
				lnd: {
					host,
					port: rest,
					ca: readFileSync(join(receiver, 'tls.cert')),
					macaroonHex: readFileSync(
						join(receiver, 'data/chain/bitcoin/regtest/readonly.macaroon')
					).toString('hex')
				},
				evidence: {
					fundingHex: funding.toHex(),
					providerFundingKey:
						state.localBasepoints.fundingPubkey.toString('hex'),
					commitmentHex: commitment.result.tx.toHex(),
					fundingSignedHex: sig.toString('hex')
				}
			};
			await observe?.(opening);

			// Both wallets sign only after the peer commitments are in place.
			const partial = await sign(contribution, funding.toHex());
			assert.equal(partial.complete, false);
			const providerTx = Transaction.fromHex(partial.hex);
			assert.equal(providerTx.getId(), funding.getId());
			assert.equal(providerTx.ins[0].witness.length, 0);
			assert(providerTx.ins[1].witness.length > 0);
			return {
				tx: funding,
				channelId: id,
				offer: {
					...opening,
					payerPoint,
					receiverCommitmentPoint:
						state.remoteCurrentPerCommitmentPoint.toString('hex'),
					providerSignedHex: partial.hex
				}
			};
		};
		const primary = await prepare(provider, 'provider');
		const second = competitor
			? await prepare(competitor, 'competitor')
			: undefined;
		const { tx, channelId, offer } = primary;
		const { point, payerPoint } = offer;
		const txid = tx.getHash();
		const proposals = second ? [primary, second] : [primary];
		if (second) {
			assert.equal(second.offer.payerPoint, payerPoint);
			assert.notEqual(second.offer.point, point);
			assert.notEqual(second.offer.provider, offer.provider);
			assert(!second.tx.ins[1].hash.equals(tx.ins[1].hash));
		}
		const alternate = options.conflict
			? await walletFixture(rpc, tx, options.conflict)
			: undefined;
		if (offline) {
			provider.destroy();
			competitor?.destroy();
			providerStopped = true;
			await restartReceiver();
			const rows = (await lnd.pendingChannels()).pending_open_channels;
			assert.equal(rows.length, proposals.length);
			for (const proposal of proposals) {
				const pending = rows.find(
					(row) => row.channel.channel_point === proposal.offer.point
				);
				assert.equal(pending?.channel.local_balance, String(balance));
			}
		}
		if (options.selfFund) {
			const calls: string[] = [];
			const session = (proposal: IProposal): IOwnerSession => ({
				...proposal.offer,
				core: {
					rpc: <T>(method: string, params: unknown[] = []): Promise<T> => {
						if (options.expectedPayerCalls) {
							if (method === 'lockunspent') {
								const [id, vout] = payerPoint.split(':');
								assert.equal(params[0], false, 'Unexpected unlock');
								assert.deepEqual(params[1], [{ txid: id, vout: Number(vout) }]);
								assert.equal(typeof params[2], 'boolean');
								calls.push(params[2] ? 'persist' : 'claim');
							} else if (method === 'signrawtransactionwithwallet') {
								assert.deepEqual(params, [proposal.offer.providerSignedHex]);
								calls.push('sign');
							} else if (method === 'sendrawtransaction') {
								assert.equal(
									Transaction.fromHex(String(params[0])).getId(),
									proposal.tx.getId()
								);
								calls.push('publish');
							}
						}
						return rpc<T>(
							'-rpcwallet=payer',
							method,
							...params.map((p) =>
								typeof p === 'string' ? p : JSON.stringify(p)
							)
						);
					}
				}
			});
			const published = await options.selfFund(
				session(primary),
				second && session(second)
			);
			if (options.expectedPayerCalls)
				assert.deepEqual(calls, options.expectedPayerCalls);
			if (options.checkPersistentLock) {
				await rpc('unloadwallet', 'payer');
				await rpc('loadwallet', 'payer');
				const [id, vout] = payerPoint.split(':');
				assert.deepEqual(await rpc('-rpcwallet=payer', 'listlockunspent'), [
					{ txid: id, vout: Number(vout) }
				]);
			}
			if (options.expectUnpublished) {
				assert.equal(published, null);
				assert.deepEqual(await rpc('getrawmempool'), []);
				for (const proposal of proposals) {
					assert.equal(await rpc('gettxout', proposal.tx.getId(), '0'), null);
					for (const input of proposal.tx.ins) {
						assert(
							await rpc(
								'gettxout',
								Buffer.from(input.hash).reverse().toString('hex'),
								String(input.index)
							)
						);
					}
				}
				return;
			}
			assert.equal(published, tx.getId());
		} else {
			const signed = await sign('payer', offer.providerSignedHex);
			assert(signed.complete);
			assert.equal(Transaction.fromHex(signed.hex).getId(), tx.getId());
			assert.equal(await rpc('sendrawtransaction', signed.hex), tx.getId());
		}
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
		assert.deepEqual(await rpc('getrawmempool'), [tx.getId()]);
		if (alternate) {
			await exerciseConflict(
				{ rpc, waitForTip, funding: tx },
				alternate,
				options
			);
			return;
		}
		if (options.delay) {
			const pendingWindow = async (): Promise<number> => {
				const rows = (await lnd.pendingChannels()).pending_open_channels;
				const entry = rows.find((row) => row.channel.channel_point === point);
				assert(
					entry &&
						entry.funding_expiry_blocks &&
						entry.funding_expiry_blocks > 0
				);
				assert.equal(entry.confirmation_height, 0);
				assert(
					entry.confirmations_until_active &&
						entry.confirmations_until_active > 0
				);
				return entry.funding_expiry_blocks;
			};
			const window = await pendingWindow();
			assert.equal(window, 2016);
			const startHeight = await rpc<number>('getblockcount');
			console.log({ startHeight, window, delay: options.delay });
			// Change only our disposable miner's block selection. The signed
			// transaction stays in its mempool, with the original txid and fee.
			const prioritize = async (delta: number): Promise<void> => {
				assert.equal(
					await rpc('prioritisetransaction', tx.getId(), '0', String(delta)),
					true
				);
			};
			await prioritize(-100000);
			const advance = async (count: number): Promise<void> => {
				while (count > 0) {
					const batch = Math.min(200, count);
					await mine(batch);
					await waitForTip();
					count -= batch;
				}
				assert.deepEqual(await rpc('getrawmempool'), [tx.getId()]);
			};
			await advance(window - 144);
			assert.equal(await pendingWindow(), 144);
			await options.onDelay?.('warning');
			if (options.delay === 'after-expiry') {
				if (options.beforeCancellation) {
					await advance(143);
					assert.equal(await pendingWindow(), 1);
					await options.beforeCancellation();
					await advance(1);
				} else {
					await advance(144);
				}
				await waitFor('LND funding cancellation', async () => {
					const { channels } = JSON.parse(
						await lncli('closedchannels', '--funding_canceled')
					);
					return channels.find(
						(row: { channel_point: string; close_type: string }) =>
							row.channel_point === point &&
							row.close_type === 'FUNDING_CANCELED'
					);
				});
				const canceledAt = await rpc<number>('getblockcount');
				assert.equal(canceledAt, startHeight + window);
				console.log({ canceledAt });
				await options.onDelay?.('canceled');
				await restartReceiver();
				assert.deepEqual(await rpc('getrawmempool'), [tx.getId()]);
			} else {
				await advance(144 - 7);
				assert.equal(await pendingWindow(), 7);
			}
			await prioritize(100000);
		}
		await mine(6);
		const output = await rpc<{
			confirmations: number;
			scriptPubKey: { hex: string };
		}>('gettxout', tx.getId(), '0');
		assert.equal(output.confirmations, 6);
		assert.equal(output.scriptPubKey.hex, tx.outs[0].script.toString('hex'));

		if (options.delay === 'after-expiry') {
			await waitForTip();
			assert.equal(
				(await lnd.pendingChannels()).pending_open_channels.length,
				0
			);
			assert.equal((await lnd.listChannels()).channels.length, 0);
			await assert.rejects(
				lncli('closechannel', '--force', '--chan_point=' + point),
				/channel not found/i
			);
			console.log({
				point,
				lateConfirmations: output.confirmations,
				nativeClose: 'channel not found'
			});
			await options.onDelay?.('confirmed');
			if (options.reorgCancellation) {
				const height = (await rpc<number>('getblockcount')) - 6;
				await replaceCancellation({ rpc, waitForTip, funding: tx }, height);
				await options.onDelay?.('reorged');
				return;
			}
			if (!options.recoverCanceled) return;

			// The signing callback belongs to the owner. The provider has been
			// offline since before publication. No live node is ever used here.
			const wallet = testWallet();
			const destination = (await wallet.newAddress()).address;
			const recovery = await options.recoverCanceled({
				destination,
				signPsbt: (packet) => wallet.signPsbt(packet)
			});
			const close = Transaction.fromHex(recovery.closeHex);
			const sweep = Transaction.fromHex(recovery.sweepHex);
			assert.equal(close.ins.length, 1);
			assert(close.ins[0].hash.equals(txid));
			assert.equal(close.ins[0].index, 0);
			assert.equal(sweep.ins.length, 1);
			assert(sweep.ins[0].hash.equals(close.getHash()));
			assert.equal(close.outs[sweep.ins[0].index].value, balance);
			assert.equal(sweep.ins[0].sequence, recovery.delay);
			assert.equal(recovery.delay, 144);
			assert.equal(sweep.outs.length, 1);
			assert(
				sweep.outs[0].script.equals(
					bitcoinAddress.toOutputScript(destination, networks.regtest)
				)
			);
			assert.equal(sweep.outs[0].value, balance - 500);
			assert.equal(
				await rpc('sendrawtransaction', recovery.closeHex),
				close.getId()
			);
			await mine(1);
			await waitForTip();
			const [premature] = await rpc<
				Array<{ allowed: boolean; 'reject-reason': string }>
			>('testmempoolaccept', JSON.stringify([recovery.sweepHex]));
			assert.equal(premature.allowed, false);
			assert.match(premature['reject-reason'], /non-BIP68-final/i);
			await mine(recovery.delay);
			await waitForTip();
			assert.equal(
				await rpc('sendrawtransaction', recovery.sweepHex),
				sweep.getId()
			);
			await mine(1);
			await waitForTip();
			await assertWalletCoin(lncli, sweep);
			assert.equal((await lnd.listPeers()).peers.length, 0);
			console.log({
				closeId: close.getId(),
				delay: recovery.delay,
				recoveredSat: sweep.outs[0].value
			});
			return;
		}
		if (offline) {
			await assertOfflineRecovery({
				lnd,
				point,
				txid,
				rpc,
				lncli,
				mine,
				waitForTip,
				onFundingSpent: options.onFundingSpent
			});
			return;
		}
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
		await observe?.({
			phase: 'active',
			provider: offer.provider,
			point,
			recipient,
			lnd: offer.lnd,
			evidence: offer.evidence
		});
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
		if (!providerStopped) {
			provider.destroy();
			competitor?.destroy();
		}
		for (const child of children.reverse()) await stop(child);
		rmSync(root, { recursive: true, force: true });
	}
}

if (require.main === module) {
	assert(
		process.argv.includes('--run'),
		'Pass --run to start disposable regtest nodes'
	);
	const scenarios = [
		'--after-expiry',
		'--before-expiry',
		'--reorg-cancellation',
		'--conflict-payer',
		'--conflict-provider'
	];
	assert(
		scenarios.filter((flag) => process.argv.includes(flag)).length <= 1,
		'Select one chain scenario'
	);
	runExternalFundingRegtest(undefined, {
		recoverOffline: process.argv.includes('--recover-offline'),
		conflict: process.argv.includes('--conflict-payer')
			? 'payer'
			: process.argv.includes('--conflict-provider')
			? 'provider'
			: undefined,
		reorgCancellation: process.argv.includes('--reorg-cancellation'),
		delay:
			process.argv.includes('--after-expiry') ||
			process.argv.includes('--reorg-cancellation')
				? 'after-expiry'
				: process.argv.includes('--before-expiry')
				? 'before-expiry'
				: undefined
	}).catch((error) => {
		console.error(error);
		process.exitCode = 1;
	});
}
