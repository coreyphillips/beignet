/**
 * One provider-opened channel to an unmodified LND receiver. Run with
 * npx ts-node scripts/regtest-live/external-funding-lnd.ts --run
 * Requires bitcoind, bitcoin-cli, lnd and lncli on PATH. Uses fresh regtest data.
 * The harness controls both wallets and sees both nodes. It proves
 * interoperability. A remote payer needs independent recipient evidence.
 */
import assert from 'node:assert/strict';
import { ChildProcess, execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import {
	chmodSync,
	closeSync,
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readFileSync,
	rmSync
} from 'node:fs';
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
import { IBranch, prepareBranch, RecoveryFork } from './lnd-recovery-fork';
import { crash, interruptRecovery } from './lnd-recovery-outage';
import { exerciseExit, ExitTest, IHistoryFixture } from './lnd-recovery-crash';
import {
	balance,
	capacity,
	fee,
	IAgreement,
	ICoin,
	IProviderOpening,
	proposeOpening,
	providerAgreements,
	providerStore,
	reviewProvider,
	providerTerms,
	ProviderStop,
	ProviderRpc
} from './lnd-provider';
import { interruptProvider, ICrashResult } from './lnd-provider-process';
import {
	replaceCancellation,
	exerciseConflict,
	walletFixture,
	IConflictOptions
} from './lnd-funding-chain';
import {
	deadlineCases,
	requiredDepth,
	exerciseDeadline,
	IDeadlineOptions
} from './lnd-funding-deadline';
import { LndRestClient } from '../../tests/lightning/interop/lnd-client';
import { createInteropNode } from '../../tests/lightning/interop/shared-helpers';

const host = '127.0.0.1';
const execute = promisify(execFile);

async function freePort(): Promise<number> {
	const server = createServer();
	server.listen(0, host);
	await once(server, 'listening');
	const address = server.address();
	assert(address && typeof address !== 'string');
	await new Promise<void>((resolve) => server.close(() => resolve()));
	return address.port;
}

export async function waitFor<T>(
	name: string,
	read: (signal: AbortSignal) => Promise<T | undefined>,
	timeoutMs = 30_000
): Promise<T> {
	// One deadline covers every read and the gaps between polls. Abort the
	// in-flight REST request even when the peer never finishes its response.
	const controller = new AbortController();
	let timer!: NodeJS.Timeout;
	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(() => {
			reject(new Error('Timed out waiting for ' + name));
			controller.abort();
		}, timeoutMs);
	});
	try {
		for (;;) {
			const value = await Promise.race([read(controller.signal), timeout]);
			if (value !== undefined) return value;
			await Promise.race([sleep(250), timeout]);
		}
	} finally {
		clearTimeout(timer);
	}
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
type RecoverOpening = (wallet: {
	destination: string;
	signPsbt: (psbt: string) => Promise<string>;
}) => Promise<{
	closeHex: string;
	sweepHex: string;
	delay: number;
} | null>;

interface IRegtestOptions extends IConflictOptions, IDeadlineOptions {
	/** Optional controls for one local interactive regtest. */
	interactive?: {
		beforeMining: (depth: number) => Promise<void>;
		beforePayment: (invoice: {
			paymentHash: string;
			amountSat: number;
			channelId: string;
		}) => Promise<void>;
		paid: (receipt: {
			paymentHash: string;
			feeSat: number;
			balanceSat: number;
		}) => void;
	};
	recoverOffline?: boolean;
	requireSix?: boolean;
	providerCrash?: {
		stop: ProviderStop;
		inspected: (result: ICrashResult) => void;
	};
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
	recoverCanceled?: RecoverOpening;
	crashExit?: ExitTest;
	recoveryFork?: RecoveryFork;
	/** Only a disposable, stopped receiver. A trusted local reader must
	 * finish synchronously before the descriptor is closed and LND restarts. */
	inspectHistory?: (fd: number) => RecoverOpening | undefined;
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
	await waitFor('confirmed channel without the opener', async (signal) =>
		(await lnd.listChannels(signal)).channels.find(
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
	if (options.deadline)
		assert(
			!options.providerCrash &&
				!options.competingOpening &&
				!options.conflict &&
				!options.delay &&
				!options.expectUnpublished
		);
	if (options.providerCrash)
		assert(
			options.recoverOffline &&
				!options.competingOpening &&
				!options.conflict &&
				!options.delay
		);
	if (options.expectedPayerCalls) assert(options.selfFund);
	if (options.checkPersistentLock) assert(options.expectUnpublished);
	if (options.competingOpening)
		assert(options.expectUnpublished && options.recoverOffline);
	assert(!(options.conflict && options.delay), 'Select one chain scenario');
	if (options.recoveryFork)
		assert(options.crashExit && !options.providerCrash && !options.conflict);
	if (options.crashExit) {
		assert(
			options.selfFund &&
				!options.inspectHistory &&
				!options.recoverCanceled &&
				!options.reorgCancellation
		);
		assert(
			options.delay === 'after-expiry' ||
				options.deadline === 'after' ||
				options.deadline === 'shallow'
		);
	}
	if (options.inspectHistory) assert(options.deadline && options.selfFund);
	assert(
		!options.reorgCancellation ||
			options.delay === 'after-expiry' ||
			(options.deadline === 'after' && options.inspectHistory)
	);
	if (options.expectUnpublished) {
		assert(options.selfFund && !options.delay && !options.conflict);
	}
	const offline =
		options.recoverOffline ||
		!!options.delay ||
		!!options.conflict ||
		!!options.deadline;
	if (options.requireSix) assert(!offline);
	if (options.interactive)
		assert(
			options.selfFund &&
				!offline &&
				!options.competingOpening &&
				!options.providerCrash &&
				!options.expectUnpublished,
			'Interactive funding requires one online owner session'
		);
	const root = mkdtempSync(join(tmpdir(), 'beignet-lnd-open-'));
	const chain = join(root, 'core');
	const receiver = join(root, 'receiver');
	const children: ChildProcess[] = [];
	const interrupt = (): void => {
		for (const child of children) child.kill('SIGTERM');
	};
	const calls: string[] = [];
	let fundingFinished = false;
	const providers: ReturnType<typeof createInteropNode>[] = [];
	let providerStopped = false;
	function openProvider(
		path: string,
		id: number
	): {
		node: ReturnType<typeof createInteropNode>;
		storage: ReturnType<typeof providerStore>;
	} {
		const storage = providerStore(path, true);
		try {
			const node = createInteropNode(id, storage);
			providers.push(node);
			return { node, storage };
		} catch (error) {
			storage.close();
			throw error;
		}
	}
	function start(command: string, args: string[]): ChildProcess {
		const child = spawn(command, args, {
			stdio: ['ignore', 'ignore', 'inherit']
		});
		child.on('error', (err) => console.error(err.message));
		children.push(child);
		return child;
	}

	try {
		process.once('SIGTERM', interrupt);
		process.once('SIGINT', interrupt);
		const file = join(root, 'provider.sqlite');
		const { node: provider, storage } = openProvider(file, 42);
		const other = options.competingOpening
			? openProvider(join(root, 'competitor.sqlite'), 43)
			: undefined;
		const competitor = other?.node;
		const otherStorage = other?.storage;
		mkdirSync(chain);
		mkdirSync(receiver);
		const corePort = await freePort();
		const coreArgs = ['-regtest', '-datadir=' + chain, '-rpcport=' + corePort];

		const syncPort = options.recoveryFork ? await freePort() : undefined;
		const pruneTest = options.recoveryFork?.startsWith('fork-prune-');
		const switchTest = options.recoveryFork?.startsWith('fork-prune-switch-');
		const stallTest = options.recoveryFork?.startsWith('fork-prune-stall-');
		const sharedTest = options.recoveryFork?.startsWith('fork-prune-shared-');
		const limitedBackup = options.recoveryFork === 'fork-prune-stall-payout';
		let pruned = false;
		const startCore = (restore = true): ChildProcess =>
			start('bitcoind', [
				...coreArgs,
				...(restore ? [] : ['-persistmempool=0']),
				'-server',
				...(syncPort
					? [
							'-listen=1',
							'-listenonion=0',
							'-bind=' + host + ':' + syncPort,
							'-port=' + syncPort
					  ]
					: ['-listen=0']),
				'-connect=0',
				'-dnsseed=0',
				'-discover=0',
				'-fallbackfee=0.00002',
				...(pruneTest ? ['-fastprune'] : []),
				...(sharedTest ? ['-v2transport=1'] : []),
				...(pruned ? ['-prune=1'] : ['-txindex=1'])
			]);
		let coreProcess = startCore();
		const coreClient =
			(connection: string[]) =>
			async <T>(...args: string[]): Promise<T> => {
				const { stdout } = await execute(
					'bitcoin-cli',
					[...connection, ...args],
					{
						// Submitting the winning block can also disconnect and
						// reconnect hundreds of blocks in a single RPC.
						timeout: [
							'generatetoaddress',
							'invalidateblock',
							'submitblock'
						].includes(args[0])
							? 120_000
							: 30_000
					}
				);
				const raw = stdout.trim();
				// bitcoin-cli prints nothing for a JSON null (e.g. a spent output).
				if (!raw) return null as T;
				try {
					return JSON.parse(raw);
				} catch {
					return raw as T;
				}
			};
		const rpc = coreClient(coreArgs);
		const info = await rpc<{ chain: string }>(
			'-rpcwait',
			'-rpcwaittimeout=20',
			'getblockchaininfo'
		);
		assert.equal(info.chain, 'regtest');
		for (const wallet of ['miner', 'payer', 'provider'])
			await rpc('createwallet', wallet);
		const seedAddress = await rpc<string>('-rpcwallet=miner', 'getnewaddress');
		await rpc('generatetoaddress', '101', seedAddress);
		// The remaining regtest rewards are unused. Keep thousands of
		// unrelated coinbase records out of the wallets under test.
		const mineTo = bitcoinAddress.toBech32(
			randomBytes(20),
			0,
			networks.regtest.bech32
		);
		const mine = (count: number): Promise<unknown> =>
			rpc('generatetoaddress', String(count), mineTo);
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
				...(options.requireSix || requiredDepth(options.deadline) === 6
					? ['--bitcoin.defaultchanconfs=6']
					: []),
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
			waitFor('LND sync', async (signal) => {
				try {
					const token = readFileSync(
						join(receiver, 'data/chain/bitcoin/regtest/readonly.macaroon')
					);
					const client = new LndRestClient(host, rest, token.toString('hex'));
					if ((await client.getInfo(signal)).synced_to_chain) return client;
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
			await waitFor('LND at the Bitcoin Core tip', async (signal) => {
				const current = await lnd.getInfo(signal);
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
		const coin = async (wallet: string): Promise<ICoin> => {
			const coins = await rpc<ICoin[]>('-rpcwallet=' + wallet, 'listunspent');
			assert.equal(coins.length, 1);
			const { txid, vout, scriptPubKey } = coins[0];
			return { txid, vout, scriptPubKey };
		};
		const connection = (): IOpening['lnd'] => ({
			host,
			port: rest,
			ca: readFileSync(join(receiver, 'tls.cert')),
			macaroonHex: readFileSync(
				join(receiver, 'data/chain/bitcoin/regtest/readonly.macaroon')
			).toString('hex')
		});
		const checkPending = async (opening: IProviderOpening): Promise<void> => {
			const pending = await waitFor(
				'pending channel',
				async (signal) =>
					(await lnd.pendingChannels(signal)).pending_open_channels.find(
						(row) => row.channel.channel_point === opening.point
					)?.channel
			);
			assert.equal(pending.remote_node_pub, opening.provider);
			assert.equal(pending.local_balance, String(balance));
			assert.equal(pending.capacity, String(capacity));
			assert.deepEqual(await rpc('getrawmempool'), []);
			await observe?.({ ...opening, phase: 'pending', lnd: connection() });
		};
		const prepare = async (
			opener: ReturnType<typeof createInteropNode>,
			db: typeof storage,
			wallet: string
		): Promise<IProposal | undefined> => {
			const agreement: IAgreement = {
				terms: providerTerms,
				requestId: randomBytes(32).toString('hex'),
				provider: opener.getNodeId(),
				recipient,
				payer: await coin('payer'),
				contribution: await coin(wallet)
			};
			const providerRpc: ProviderRpc = (method, ...params) =>
				rpc('-rpcwallet=' + wallet, method, ...params);
			let proposal;
			if (options.providerCrash) {
				// Hand the fresh store to the real opener process before dialing.
				provider.destroy();
				providerStopped = true;
				proposal = await interruptProvider(
					file,
					agreement,
					peer,
					options.providerCrash.stop,
					providerRpc,
					checkPending,
					async () => {
						await rpc('unloadwallet', wallet);
						await rpc('loadwallet', wallet);
					},
					options.providerCrash.inspected
				);
				if (!proposal) {
					assert.deepEqual(await rpc('getrawmempool'), []);
					for (const input of [agreement.payer, agreement.contribution])
						assert(await rpc('gettxout', input.txid, String(input.vout)));
					return undefined;
				}
			} else {
				proposal = await proposeOpening(
					opener,
					db,
					agreement,
					peer,
					providerRpc,
					checkPending,
					() => undefined
				);
			}
			const tx = Transaction.fromHex(proposal.evidence.fundingHex);
			return {
				tx,
				channelId: tx.getHash(),
				offer: { ...proposal, phase: 'pending', lnd: connection() }
			};
		};
		const primary = await prepare(provider, storage, 'provider');
		if (!primary) return;
		const second =
			competitor && otherStorage
				? await prepare(competitor, otherStorage, 'competitor')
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
		let alternative: Transaction | undefined;
		const forkMode = options.recoveryFork;
		if (
			forkMode === 'fork-input' ||
			forkMode === 'fork-deep-provider' ||
			forkMode === 'fork-resume-provider' ||
			(pruneTest && forkMode?.endsWith('-provider'))
		)
			alternative = await walletFixture(rpc, tx, 'provider');
		// The separate fixture wallet prepares both mutually exclusive spends
		// before the owner signs. Restoration has no signing capability.
		const successor =
			forkMode === 'fork-prune-switch-provider'
				? await walletFixture(rpc, tx, 'provider')
				: undefined;
		if (forkMode === 'fork-deep-payer')
			alternative = await walletFixture(rpc, tx, 'payer');
		if (
			forkMode === 'fork-peer' ||
			forkMode === 'fork-deep-peer' ||
			forkMode === 'fork-deep-early' ||
			forkMode === 'fork-resume-peer'
		) {
			// Retain the other party's initial commitment only in this isolated
			// never-active fixture. No peer or receiver signs during the fork.
			const channel = provider.getChannelManager().getChannel(channelId);
			const signer = channel?.getSigner();
			assert(channel && signer);
			const plan = channel.prepareForceClose(signer);
			assert(plan.ok, 'Missing initial provider commitment');
			alternative = Transaction.fromBuffer(plan.commitmentTx);
			assert.equal(
				alternative.getId(),
				Transaction.fromHex(offer.evidence.commitmentHex).getId()
			);
		}
		if (offline) {
			if (!providerStopped) provider.destroy();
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
		const withhold = options.deadline && options.deadline !== 'mempool';
		let signedHex: string | undefined;
		if (options.selfFund) {
			const session = (proposal: IProposal): IOwnerSession => ({
				...proposal.offer,
				core: {
					rpc: <T>(method: string, params: unknown[] = []): Promise<T> => {
						checkOwnerMethod(method, fundingFinished, pruneTest);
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
						if (withhold) assert.notEqual(method, 'sendrawtransaction');
						const reply = rpc<T>(
							'-rpcwallet=payer',
							method,
							...params.map((p) =>
								typeof p === 'string' ? p : JSON.stringify(p)
							)
						);
						if (options.deadline && method === 'signrawtransactionwithwallet')
							return reply.then((result) => {
								assert(!signedHex);
								const signed = result as { complete: boolean; hex: string };
								assert(signed.complete);
								signedHex = signed.hex;
								return result;
							});
						return reply;
					}
				}
			});
			const published = await options.selfFund(
				session(primary),
				second && session(second)
			);
			fundingFinished = true;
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
			assert.equal(published, withhold ? null : tx.getId());
		} else {
			const signed = await sign('payer', offer.providerSignedHex);
			assert(signed.complete);
			assert.equal(Transaction.fromHex(signed.hex).getId(), tx.getId());
			signedHex = signed.hex;
			if (!withhold)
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
		const canceled = async (): Promise<boolean> => {
			const { channels } = JSON.parse(
				await lncli('closedchannels', '--funding_canceled')
			);
			return channels.some(
				(row: { channel_point: string; close_type: string }) =>
					row.channel_point === point && row.close_type === 'FUNDING_CANCELED'
			);
		};
		const restartCore = async (restore: boolean): Promise<void> => {
			coreProcess = startCore(restore);
			const status = await rpc<{ chain: string; blocks: number }>(
				'-rpcwait',
				'-rpcwaittimeout=30',
				'getblockchaininfo'
			);
			assert.equal(status.chain, 'regtest');
			await waitFor('Core mempool and transaction index', async () => {
				const pool = await rpc<{ loaded: boolean }>('getmempoolinfo');
				if (pruned) return pool.loaded ? true : undefined;
				const { txindex } = await rpc<{
					txindex?: { synced: boolean; best_block_height: number };
				}>('getindexinfo', 'txindex');
				if (
					pool.loaded &&
					txindex?.synced &&
					txindex.best_block_height === status.blocks
				)
					return true;
				return undefined;
			});
			const wallets = await rpc<string[]>('listwallets');
			for (const name of ['miner', 'payer', 'provider']) {
				if (!wallets.includes(name)) await rpc('loadwallet', name);
			}
		};
		let branch: IBranch | undefined;
		let source: typeof rpc | undefined;
		let backupSource: typeof rpc | undefined;
		let primaryArchive: ChildProcess | undefined;
		const prepareOfflineBranch = async (
			mode: RecoveryFork,
			accepted: readonly Transaction[]
		): ReturnType<typeof prepareBranch> => {
			assert(syncPort && providerStopped);
			const startArchive = async (name: string): Promise<typeof rpc> => {
				const dir = join(root, name);
				mkdirSync(dir);
				const args = [
					'-regtest',
					'-datadir=' + dir,
					'-rpcport=' + (await freePort())
				];
				const child = start('bitcoind', [
					...args,
					...(sharedTest ? ['-v2transport=1'] : []),
					...(name === 'backup-branch' && limitedBackup
						? ['-prune=1', '-fastprune']
						: []),
					'-server',
					'-listen=0',
					'-connect=' + host + ':' + syncPort,
					'-disablewallet',
					'-dnsseed=0',
					'-discover=0'
				]);
				if (name === 'branch') primaryArchive = child;
				const archive = coreClient(args);
				await archive('-rpcwait', '-rpcwaittimeout=30', 'getblockchaininfo');
				return archive;
			};
			const miner = await startArchive('branch');
			if (pruneTest) source = miner;
			const best = await rpc<string>('getbestblockhash');
			// Import the full 2,016-block timeout before cutting the owner.
			await waitFor(
				'second miner to sync',
				async () =>
					(await miner('getbestblockhash')) === best ? true : undefined,
				75_000
			);
			await miner('setnetworkactive', 'false');
			await waitFor('second miner to disconnect', async () =>
				(await miner('getconnectioncount')) === 0 ? true : undefined
			);
			if (switchTest || stallTest || sharedTest) {
				// A second walletless archive syncs the winning branch before pruning.
				backupSource = await startArchive('backup-branch');
				await backupSource('setnetworkactive', 'false');
			}
			branch = await prepareBranch({
				mode,
				local: rpc,
				miner,
				address: seedAddress,
				funding: tx,
				accepted,
				alternative,
				successor
			});
			return branch;
		};
		// Only the controller has these capabilities. The owner keeps its
		// read-only chain interface throughout pruning and restoration.
		const history: IHistoryFixture | undefined = pruneTest
			? {
					prune: async (): Promise<void> => {
						assert(source && !pruned);
						const limit = await rpc<number>('getblockcount');
						await mine(300);
						await waitForTip();
						// Bring the archive to the same tip before the original node
						// switches to limited history. Neither peer needs a chain sync
						// when they reconnect for individual old blocks.
						const tip = await rpc<string>('getbestblockhash');
						for (const archive of backupSource
							? [source, backupSource]
							: [source]) {
							await archive('setnetworkactive', 'true');
							await waitFor(
								'archive at the extended tip',
								async () =>
									(await archive('getbestblockhash')) === tip
										? true
										: undefined,
								75_000
							);
							await archive('setnetworkactive', 'false');
							if (limitedBackup && archive === backupSource) {
								const last = await archive<number>(
									'pruneblockchain',
									String(limit)
								);
								assert(
									last >= limit - 306 + 7,
									'Backup still has the test block'
								);
								console.log({ backupPrunedThrough: last });
							}
						}
						await waitFor('archive to leave', async () =>
							(await rpc('getconnectioncount')) === 0 ? true : undefined
						);
						await stop(receiverProcess);
						await stop(coreProcess);
						assert.equal(receiverProcess.exitCode, 0);
						assert.equal(coreProcess.exitCode, 0);
						pruned = true;
						await restartCore(true);
						assert.deepEqual(await rpc('getindexinfo', 'txindex'), {});
						const last = await rpc<number>('pruneblockchain', String(limit));
						assert(last > limit - 307, 'Expected pruned replacement blocks');
						await restartReceiver();
						assert(await canceled());
						console.log({ lastPruned: last, priorTip: limit });
					},
					connect: async (backupFirst = false): Promise<number> => {
						assert(source && pruned);
						if (backupFirst) assert(sharedTest && backupSource);
						const first = backupFirst ? backupSource : source;
						const secondArchive = backupFirst ? source : backupSource;
						assert(first);
						await first('setnetworkactive', 'true');
						// Reverse the order after restart so a different archive
						// takes the old numeric ID. Never infer order from the list.
						const firstId =
							stallTest || sharedTest
								? await waitFor('first archive', async () => {
										const peers =
											await rpc<{ id: number; version: number }[]>(
												'getpeerinfo'
											);
										return peers.length === 1 && peers[0].version > 0
											? peers[0].id
											: undefined;
								  })
								: undefined;
						await secondArchive?.('setnetworkactive', 'true');
						return waitFor('isolated history source', async () => {
							const peers =
								await rpc<{ id: number; version: number }[]>('getpeerinfo');
							const count = backupSource ? 2 : 1;
							assert(peers.length <= count);
							if (peers.length === count && peers.every((p) => p.version > 0)) {
								const id = firstId ?? peers[0].id;
								assert(peers.some((p) => p.id === id));
								return id;
							}
							return undefined;
						});
					},
					pausePrimary: (): (() => void) => {
						const child = primaryArchive;
						assert((stallTest || sharedTest) && pruned && child);
						assert(child.kill('SIGSTOP'));
						return () => {
							assert(child.kill('SIGCONT'));
						};
					},
					disconnect: async (): Promise<void> => {
						assert(source && pruned);
						await source('setnetworkactive', 'false');
						await backupSource?.('setnetworkactive', 'false');
						await waitFor('history source to leave', async () =>
							(await rpc('getconnectioncount')) === 0 ? true : undefined
						);
					},
					restart: async (): Promise<void> => {
						assert(pruned);
						const tip = await rpc('getbestblockhash');
						if (forkMode === 'fork-prune-payout' || sharedTest) {
							// Also cover a delivery flushed before the owner could observe it.
							const flushed = await rpc<{ bestblock: string }>(
								'gettxoutsetinfo',
								'none'
							);
							assert.equal(flushed.bestblock, tip);
						}
						await Promise.all([crash(coreProcess), crash(receiverProcess)]);
						await restartCore(true);
						assert.equal(await rpc('getbestblockhash'), tip);
						await restartReceiver();
						assert(await canceled());
					}
			  }
			: undefined;
		const runInterruptedExit = async (
			run: ExitTest,
			withArchive: boolean
		): Promise<void> => {
			let archive: string | undefined;
			if (withArchive) {
				// Preserve one read-only snapshot in the disposable fixture's private
				// directory. Each new owner independently checks it against LND.
				await stop(receiverProcess);
				assert.equal(receiverProcess.exitCode, 0, 'Unclean receiver shutdown');
				archive = join(root, 'stopped-channel.db');
				copyFileSync(join(receiver, 'data/graph/regtest/channel.db'), archive);
				chmodSync(archive, 0o400);
				await restartReceiver();
			}
			assert(await canceled());
			assert.equal((await lnd.listPeers()).peers.length, 0);
			const wallet = testWallet();
			await exerciseExit(
				{ rpc, waitForTip, funding: tx },
				{
					// All local recovery owners of this receiver use one reservation file.
					walletFile: join(root, 'receiver-recovery.json'),
					destination: (await wallet.newAddress()).address,
					signPsbt: (packet) => wallet.signPsbt(packet)
				},
				archive,
				mine,
				(sweep) => assertWalletCoin(lncli, sweep),
				(outage, accepted) =>
					interruptRecovery(
						{
							prepareBranch: forkMode
								? (): ReturnType<typeof prepareBranch> =>
										prepareOfflineBranch(forkMode, accepted)
								: undefined,
							rpc,
							waitForTip,
							funding: tx,
							core: coreProcess,
							receiver: receiverProcess,
							startCore: restartCore,
							startReceiver: restartReceiver,
							canceled
						},
						outage
					),
				(fixture) =>
					run({
						...fixture,
						history,
						changeBranch: async () => {
							assert(branch && (forkMode === 'fork-resume-peer' || switchTest));
							if (switchTest) backupSource = undefined;
							await branch.changeBranch();
							await waitForTip();
							assert(await canceled());
						}
					})
			);
			assert.equal((await lnd.listPeers()).peers.length, 0);
		};
		const runExit = async (recover: RecoverOpening): Promise<void> => {
			// The signing callback belongs to the owner. The provider has been
			// offline since before publication. No live node is ever used here.
			const wallet = testWallet();
			const destination = (await wallet.newAddress()).address;
			const tip = await rpc<string>('getbestblockhash');
			const recovery = await recover({
				destination,
				signPsbt: (packet) => wallet.signPsbt(packet)
			});
			if (options.reorgCancellation) {
				assert.equal(recovery, null);
				return;
			}
			assert(recovery);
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
			assert.equal(await rpc('getbestblockhash'), tip);
			assert(await rpc('gettxout', tx.getId(), '0'));
			assert(await canceled());
			assert.equal((await lnd.listPeers()).peers.length, 0);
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
		};
		if (options.deadline) {
			assert(signedHex);
			const result = await exerciseDeadline({
				rpc,
				funding: tx,
				signedHex,
				scenario: options.deadline,
				receiver: () => lnd,
				stopReceiver: () => stop(receiverProcess),
				restartReceiver,
				canceled,
				mine,
				waitFor,
				waitForTip,
				observe: options.onDeadline
			});
			let recover: RecoverOpening | undefined;
			if (options.inspectHistory) {
				await stop(receiverProcess);
				assert.equal(receiverProcess.exitCode, 0, 'Unclean receiver shutdown');
				const fd = openSync(
					join(receiver, 'data/graph/regtest/channel.db'),
					'r'
				);
				try {
					recover = options.inspectHistory(fd);
				} finally {
					closeSync(fd);
				}
				await restartReceiver();
				assert.equal(!!recover, result === 'canceled');
			}
			if (result === 'canceled') {
				await assert.rejects(
					lncli('closechannel', '--force', '--chan_point=' + point),
					/channel not found/i
				);
				assert.deepEqual(await rpc('getrawmempool'), []);
				console.log({ point, nativeClose: 'channel not found' });
				if (options.reorgCancellation) {
					const height = (await rpc<number>('getblockcount')) - 6;
					await replaceCancellation({ rpc, waitForTip, funding: tx }, height);
				}
				if (options.crashExit)
					await runInterruptedExit(options.crashExit, true);
				if (recover) await runExit(recover);
			} else {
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
			}
			return;
		}
		assert.deepEqual(await rpc('getrawmempool'), [tx.getId()]);
		if (options.providerCrash) {
			// Even an intact signed record cannot supply an offer after the
			// payer has spent the inputs. The restart can only inspect Core.
			const reopened = providerStore(file, false);
			try {
				const [saved] = providerAgreements(reopened);
				const read: ProviderRpc = (method, ...params) => {
					assert(
						['getblockchaininfo', 'listlockunspent', 'gettxout'].includes(
							method
						)
					);
					return rpc('-rpcwallet=provider', method, ...params);
				};
				await assert.rejects(
					reviewProvider(reopened, saved, read),
					/Provider lock missing|Provider opening input unavailable/
				);
			} finally {
				reopened.close();
			}
		}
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
				await waitFor(
					'LND funding cancellation',
					async () => (await canceled()) || undefined
				);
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
		// For a live payment, mine exactly the depth requested by the receiver.
		// The separate offline recovery scenarios still wait for six blocks.
		let depth = 6;
		if (!offline) {
			const { pending_open_channels: pending } = await lnd.pendingChannels();
			const row = pending.find((item) => item.channel.channel_point === point);
			assert(row);
			const required = row.confirmations_until_active;
			assert(required === 1 || required === 6);
			assert.equal(required, options.requireSix ? 6 : 1);
			depth = required;
		}
		if (options.interactive) {
			assert.deepEqual(await rpc('getrawmempool'), [tx.getId()]);
			await options.interactive.beforeMining(depth);
		}
		if (options.requireSix) {
			await mine(1);
			await waitForTip();
			await waitFor('five confirmations still needed', async (signal) =>
				(await lnd.pendingChannels(signal)).pending_open_channels.find(
					(row) =>
						row.channel.channel_point === point &&
						row.confirmations_until_active === 5
				)
			);
			assert.equal((await lnd.listChannels()).channels.length, 0);
			await mine(depth - 1);
		} else await mine(depth);
		const output = await rpc<{
			confirmations: number;
			scriptPubKey: { hex: string };
		}>('gettxout', tx.getId(), '0');
		assert.equal(output.confirmations, depth);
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
			if (options.crashExit) await runInterruptedExit(options.crashExit, false);
			if (!options.recoverCanceled) return;

			await runExit(options.recoverCanceled);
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
		const active = await waitFor('active channel', async (signal) =>
			(await lnd.listChannels(signal)).channels.find(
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
		const paymentHash = invoice.paymentHash.toString('hex');
		await options.interactive?.beforePayment({
			paymentHash,
			amountSat: 1000,
			channelId: active.chan_id
		});
		const stdout = await lncli(
			'payinvoice',
			'--force',
			'--json',
			'--timeout=20s',
			...(options.interactive
				? ['--fee_limit=0', '--outgoing_chan_id=' + active.chan_id]
				: []),
			invoice.bolt11
		).catch((err) => {
			if (err.stdout && !options.interactive)
				console.error('Payment response', err.stdout);
			throw err;
		});
		const payment = JSON.parse(stdout);
		assert.equal(payment.status, 'SUCCEEDED');
		const paid = await rpc<{ confirmations: number }>(
			'gettxout',
			tx.getId(),
			'0'
		);
		assert.equal(paid.confirmations, depth);
		assert.equal(payment.value_sat, '1000');
		assert.equal(payment.payment_hash, paymentHash);
		const current = (await lnd.listChannels()).channels.find(
			(row) => row.channel_point === point
		);
		assert.equal(current?.local_balance, String(balance - 1000));
		if (options.interactive) {
			const successful = payment.htlcs.filter(
				(part: { status: string }) => part.status === 'SUCCEEDED'
			);
			assert.equal(successful.length, 1);
			const { hops } = successful[0].route;
			assert.equal(hops.length, 1);
			assert.equal(hops[0].chan_id, active.chan_id);
			assert.equal(hops[0].pub_key, provider.getNodeId());
			assert.equal(payment.fee_msat, '0');
			options.interactive.paid({
				paymentHash,
				feeSat: 0,
				balanceSat: Number(current.local_balance)
			});
		}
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
		try {
			if (!providerStopped) for (const node of providers) node.destroy();
			for (const child of children.reverse()) await stop(child);
		} finally {
			rmSync(root, { recursive: true, force: true });
			if (fundingFinished && options.expectedPayerCalls)
				assert.deepEqual(calls, options.expectedPayerCalls);
		}
	}
}

const ownerReads = new Set([
	'getaddressinfo',
	'getbestblockhash',
	'getblock',
	'getblockchaininfo',
	'getblockcount',
	'getblockhash',
	'getblockheader',
	'getchaintips',
	'getconnectioncount',
	'getpeerinfo',
	'getrawmempool',
	'getrawtransaction',
	'gettxout',
	'gettxspendingprevout',
	'listlockunspent',
	'testmempoolaccept'
]);

export function checkOwnerMethod(
	method: string,
	fundingFinished: boolean,
	restoreHistory = false
): void {
	const walletWrite = [
		'lockunspent',
		'signrawtransactionwithwallet',
		'sendrawtransaction'
	].includes(method);
	assert(
		ownerReads.has(method) ||
			(restoreHistory && method === 'getblockfrompeer') ||
			(walletWrite && !fundingFinished),
		'Unexpected payer RPC: ' + method
	);
}

const crashStages: Record<ProviderStop, ICrashResult['stage']> = {
	reserved: 'reserved',
	claimed: 'reserved',
	accepted: 'negotiating',
	prepared: 'prepared',
	sent: 'prepared',
	committed: 'committed',
	signing: 'signing',
	'after-sign': 'signing',
	signed: 'signed',
	delivered: 'signed'
};

export function regtestOptions(args: string[]): IRegtestOptions {
	assert(
		args.includes('--run'),
		'Pass --run to start disposable regtest nodes'
	);
	const flags = args.filter((flag) => flag !== '--run');
	assert(flags.length === args.length - 1, 'Pass --run once');
	if (!flags.length) return {};
	const [scenario, value] = flags;
	if (scenario === '--provider-crash') {
		assert(
			flags.length === 2 &&
				Object.prototype.hasOwnProperty.call(crashStages, value),
			'Select one valid provider crash point'
		);
		const crashPoint = value as ProviderStop;
		const stage = crashStages[crashPoint];
		return {
			recoverOffline: true,
			providerCrash: {
				stop: crashPoint,
				inspected(result): void {
					assert.deepEqual(result, {
						stage,
						signatures: Number(
							crashPoint === 'after-sign' || stage === 'signed'
						),
						deliveries: Number(crashPoint === 'delivered'),
						locked: stage !== 'reserved'
					});
					console.log({ stop: crashPoint, ...result });
				}
			}
		};
	}
	assert.equal(flags.length, 1, 'Select one chain scenario');
	if (Object.prototype.hasOwnProperty.call(deadlineCases, scenario))
		return { deadline: deadlineCases[scenario as keyof typeof deadlineCases] };
	switch (scenario) {
		case '--recover-offline':
			return { recoverOffline: true };
		case '--conflict-payer':
			return { conflict: 'payer' };
		case '--conflict-provider':
			return { conflict: 'provider' };
		case '--after-expiry':
			return { delay: 'after-expiry' };
		case '--before-expiry':
			return { delay: 'before-expiry' };
		case '--reorg-cancellation':
			return { reorgCancellation: true, delay: 'after-expiry' };
		default:
			throw new Error('Unknown regtest option: ' + scenario);
	}
}

if (require.main === module) {
	runExternalFundingRegtest(
		undefined,
		regtestOptions(process.argv.slice(2))
	).catch((error) => {
		console.error(error);
		process.exitCode = 1;
	});
}
