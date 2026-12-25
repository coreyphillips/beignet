/**
 * Node-hosted guardians end to end over the daemon (issue #699 phases B and
 * C): three daemons serve the reference guardian at their Lightning
 * addresses, a fourth resolves their URIs to guardian entries, pins them in
 * quorum mode, registers over bolt8 sessions and journals durably; the
 * hosts report the set. Then the guardian-only lane (D6): a host whose own
 * writer lease is quarantined, because its guardians are down, still
 * answers guardian traffic.
 *
 * Boots offline (unreachable Electrum, the recovery-surface pattern).
 */

import { expect } from 'chai';
import * as fs from 'fs';
import * as http from 'http';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { AddressInfo } from 'net';
import * as bip39 from 'bip39';
import { IStartedDaemon, startDaemon } from '../../src/cli/daemon';
import { BeignetError } from '../../src/cli/errors';
import {
	GuardianClient,
	bolt8GuardianTransport,
	decodeRecoveryCapsuleBlob,
	CRASH_V1_PROFILE,
	GuardianStatus,
	computeGuardianSetId,
	deriveRecoveryRoot,
	encryptRecoveryCapsule,
	ROTATION_META_KEYS
} from '../../src/lightning/recovery';
import {
	LnCoinType,
	deriveLightningKeysFromMnemonic
} from '../../src/lightning/keys/wallet-keys';
import { LightningNode } from '../../src/lightning/node/lightning-node';
import { SqliteStorage } from '../../src/lightning/storage/sqlite-storage';
import { deriveStorageKey } from '../../src/lightning/storage/encryption';

const MNEMONICS = [
	'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about',
	'zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo wrong',
	'legal winner thank year wave sausage worth useful legal winner thank yellow',
	'letter advice cage absurd amount doctor acoustic avoid letter advice cage above'
];

const OFFLINE = {
	electrumHost: '127.0.0.1',
	electrumPort: 65529,
	electrumTls: false,
	rapidGossipSync: false,
	autoGossipSync: false,
	logLevel: 'silent' as const,
	network: 'regtest' as const,
	daemonPort: 0
};

function tmpDir(tag: string): string {
	return fs.mkdtempSync(
		path.join(os.tmpdir(), `beignet-guardian-host-${tag}-`)
	);
}

function portOf(daemon: IStartedDaemon): number {
	return (daemon.server.address() as AddressInfo).port;
}

async function freePort(): Promise<number> {
	return new Promise((resolve) => {
		const probe = net.createServer();
		// The address the daemon binds: a port free on loopback alone can still
		// be taken there.
		probe.listen(0, '0.0.0.0', () => {
			const port = (probe.address() as AddressInfo).port;
			probe.close(() => resolve(port));
		});
	});
}

function request(
	port: number,
	method: string,
	urlPath: string,
	body?: Record<string, unknown>
): Promise<{ status: number; body: Record<string, unknown> }> {
	return new Promise((resolve, reject) => {
		const payload = body ? JSON.stringify(body) : undefined;
		const headers: Record<string, string | number> = {};
		if (payload) {
			headers['Content-Type'] = 'application/json';
			headers['Content-Length'] = Buffer.byteLength(payload);
		}
		const req = http.request(
			{ hostname: '127.0.0.1', port, path: urlPath, method, headers },
			(res) => {
				const chunks: Buffer[] = [];
				res.on('data', (chunk: Buffer) => chunks.push(chunk));
				res.on('end', () => {
					try {
						resolve({
							status: res.statusCode!,
							body: JSON.parse(Buffer.concat(chunks).toString())
						});
					} catch {
						resolve({ status: res.statusCode!, body: {} });
					}
				});
			}
		);
		req.on('error', reject);
		if (payload) req.write(payload);
		req.end();
	});
}

async function waitFor(
	predicate: () => boolean | Promise<boolean>,
	timeoutMs = 30_000
): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		if (await predicate()) return;
		if (Date.now() > deadline) throw new Error('waitFor timed out');
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
}

/** A node:error as the onError callback receives it. */
interface IErrorEvent {
	code: string;
	message: string;
}

interface IListenerProblem {
	port: number;
	state: string;
	message: string;
	errno?: string;
}

/** The listener fields of GET /info (issues #861 and #933). */
interface IListenerInfo {
	listening: boolean;
	listenPort?: number;
	listenError?: IListenerProblem;
	websocketListenError?: IListenerProblem;
}

interface IHost {
	daemon: IStartedDaemon;
	dir: string;
	listenPort: number;
	uri: string;
}

async function startHost(
	index: number,
	extra: Record<string, unknown> = {}
): Promise<IHost> {
	const dir = tmpDir(`host-${index}`);
	const listenPort = await freePort();
	const daemon = await startDaemon({
		...OFFLINE,
		mnemonic: MNEMONICS[index],
		dataDir: dir,
		listenPort,
		guardianServe: true,
		...extra
	});
	const info = await request(portOf(daemon), 'GET', '/info');
	const nodeId = (info.body.result as { nodeId: string }).nodeId;
	return { daemon, dir, listenPort, uri: `${nodeId}@127.0.0.1:${listenPort}` };
}

async function stopAll(hosts: Array<IHost | null>): Promise<void> {
	for (const host of hosts) {
		if (!host) continue;
		try {
			await host.daemon.stop();
		} catch {
			// Already stopped.
		}
		fs.rmSync(host.dir, { recursive: true, force: true });
	}
}

describe('Guardian host surface: config', () => {
	it('refuses guardianServe without a listen port and validates the limits', async function (): Promise<void> {
		this.timeout(60_000);
		const dir = tmpDir('config');
		const refused = async (
			opts: Record<string, unknown>,
			pattern: RegExp
		): Promise<void> => {
			let error: unknown;
			try {
				const daemon = await startDaemon({
					...OFFLINE,
					mnemonic: MNEMONICS[0],
					dataDir: dir,
					...opts
				});
				await daemon.stop();
			} catch (e) {
				error = e;
			}
			expect(error, 'expected startDaemon to refuse').to.be.instanceOf(
				BeignetError
			);
			expect((error as Error).message).to.match(pattern);
		};
		try {
			await refused({ guardianServe: true }, /needs listenPort/);
			await refused(
				{
					guardianServe: true,
					listenPort: await freePort(),
					guardianMaxSets: 0
				},
				/guardianMaxSets/
			);
			await refused(
				{
					guardianServe: true,
					listenPort: await freePort(),
					guardianMaxCiphertextBytes: 17 * 1024 * 1024
				},
				/guardianMaxCiphertextBytes/
			);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe('Guardian host surface: a listen port another process holds (issue #861)', () => {
	/** Hold a port on every interface, as PeerManager binds by default. */
	async function squat(): Promise<{ port: number; squatter: net.Server }> {
		const port = await freePort();
		const squatter = net.createServer();
		await new Promise<void>((resolve, reject) => {
			squatter.once('error', reject);
			squatter.listen(port, '0.0.0.0', () => resolve());
		});
		return { port, squatter };
	}

	async function release(squatter: net.Server): Promise<void> {
		await new Promise<void>((resolve) => squatter.close(() => resolve()));
	}

	it('reports the refused bind as LISTEN_FAILED and in the status routes, and keeps running', async function (): Promise<void> {
		this.timeout(60_000);
		const dir = tmpDir('squatted');
		const { port, squatter } = await squat();
		const errors: IErrorEvent[] = [];
		let daemon: IStartedDaemon | null = null;
		try {
			// Not fatal, even for a guardian host.
			daemon = await startDaemon({
				...OFFLINE,
				mnemonic: MNEMONICS[0],
				dataDir: dir,
				listenPort: port,
				guardianServe: true,
				onError: (e: IErrorEvent) => errors.push(e)
			});
			const daemonPort = portOf(daemon);

			const failed = errors.filter((e) => e.code === 'LISTEN_FAILED');
			expect(failed, JSON.stringify(errors)).to.have.length(1);
			expect(failed[0].message).to.include(`port ${port}`);
			expect(failed[0].message).to.match(/EADDRINUSE/);
			expect(failed[0].message).to.match(/inbound peers cannot connect/);
			expect(failed[0].message).to.match(/guardian/);

			const info = (await request(daemonPort, 'GET', '/info')).body
				.result as IListenerInfo;
			expect(info.listening).to.equal(false);
			expect(info.listenPort).to.equal(port);
			expect(info.listenError?.state).to.equal('failed');
			expect(info.listenError?.port).to.equal(port);
			expect(info.listenError?.errno).to.equal('EADDRINUSE');
			expect(info.listenError?.message).to.match(/EADDRINUSE/);
			expect(info.websocketListenError).to.equal(undefined);

			// Hosting is configured but nobody can dial it.
			const host = (await request(daemonPort, 'GET', '/guardian/status')).body
				.result as {
				serving: boolean;
				guardianId?: string;
				listenError?: IListenerProblem;
			};
			expect(host.serving).to.equal(false);
			expect(host.guardianId).to.match(/^[0-9a-f]{64}$/);
			expect(host.listenError?.state).to.equal('failed');

			const logs = (await request(daemonPort, 'GET', '/logs?category=error'))
				.body.result as Array<{ action: string }>;
			expect(logs.some((e) => e.action === 'LISTEN_FAILED')).to.equal(true);
			expect((await request(daemonPort, 'GET', '/node/uri')).status).to.equal(
				404
			);
		} finally {
			if (daemon) await daemon.stop();
			await release(squatter);
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it('boots when the onError observer throws on LISTEN_FAILED', async function (): Promise<void> {
		this.timeout(60_000);
		const dir = tmpDir('squatted-throw');
		const { port, squatter } = await squat();
		let daemon: IStartedDaemon | null = null;
		let thrown = 0;
		try {
			daemon = await startDaemon({
				...OFFLINE,
				mnemonic: MNEMONICS[0],
				dataDir: dir,
				listenPort: port,
				onError: (e: IErrorEvent) => {
					if (e.code !== 'LISTEN_FAILED') return;
					thrown++;
					throw new Error('observer failed');
				}
			});
			// The observer did run, and threw, during the boot.
			expect(thrown).to.equal(1);
			const info = (await request(portOf(daemon), 'GET', '/info')).body
				.result as IListenerInfo;
			expect(info.listening).to.equal(false);
			expect(info.listenError?.state).to.equal('failed');
			expect(info.listenError?.errno).to.equal('EADDRINUSE');
		} finally {
			if (daemon) await daemon.stop();
			await release(squatter);
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe('Guardian host surface: a wallet guarded by three beignet nodes', () => {
	const hosts: Array<IHost | null> = [];
	let wallet: IStartedDaemon | null = null;
	let walletDir: string | null = null;
	let pinned: string[] = [];
	let walletListen = 0;
	const walletErrors: IErrorEvent[] = [];
	let restored: IStartedDaemon | null = null;
	let restoredDir: string | null = null;

	after(async function (): Promise<void> {
		this.timeout(60_000);
		if (restored) {
			try {
				await restored.stop();
			} catch {
				// Already stopped.
			}
		}
		if (restoredDir) fs.rmSync(restoredDir, { recursive: true, force: true });
		if (wallet) {
			try {
				await wallet.stop();
			} catch {
				// Already stopped.
			}
		}
		if (walletDir) fs.rmSync(walletDir, { recursive: true, force: true });
		await stopAll(hosts.splice(0));
	});

	it('resolves Lightning URIs to guardian entries, registers over bolt8 and journals durably', async function (): Promise<void> {
		this.timeout(180_000);
		hosts.push(await startHost(0), await startHost(1), await startHost(2));
		const [a, b, c] = hosts as IHost[];

		// Hosting reports itself, with nothing served yet.
		const hostStatus = await request(
			portOf(a.daemon),
			'GET',
			'/guardian/status'
		);
		expect(hostStatus.status).to.equal(200);
		const before = hostStatus.body.result as {
			serving: boolean;
			guardianId: string;
			sets: unknown[];
			listenError?: unknown;
		};
		expect(before.serving).to.equal(true);
		expect(before.guardianId).to.match(/^[0-9a-f]{64}$/);
		expect(before.sets).to.have.length(0);
		expect(before.listenError).to.equal(undefined);
		// Guardians are dialled at the host's Lightning address: it is bound.
		const hostInfo = (await request(portOf(a.daemon), 'GET', '/info')).body
			.result as IListenerInfo;
		expect(hostInfo.listening).to.equal(true);
		expect(hostInfo.listenPort).to.equal(a.listenPort);
		expect(hostInfo.listenError).to.equal(undefined);

		// One host resolves the others' URIs (and its own) to entries.
		const entries: string[] = [];
		for (const host of [a, b, c]) {
			const resolved = await request(
				portOf(a.daemon),
				'POST',
				'/recovery/resolve-guardian',
				{
					uri: host.uri
				}
			);
			expect(resolved.status, JSON.stringify(resolved.body)).to.equal(200);
			const result = resolved.body.result as {
				guardianId: string;
				url: string;
				entry: string;
				guardianSetIds: string[];
			};
			expect(result.url).to.equal(
				`bolt8://${host.uri.split('@')[0]}@127.0.0.1:${host.listenPort}`
			);
			expect(result.entry).to.equal(`${result.guardianId}@${result.url}`);
			expect(result.guardianSetIds).to.have.length(0);
			entries.push(result.entry);
		}
		expect(new Set(entries.map((e) => e.slice(0, 64))).size).to.equal(3);
		// A dead address is reported, not hung on.
		const dead = await request(
			portOf(a.daemon),
			'POST',
			'/recovery/resolve-guardian',
			{
				uri: `${a.uri.split('@')[0]}@127.0.0.1:1`
			}
		);
		expect(dead.status).to.not.equal(200);
		expect(JSON.stringify(dead.body)).to.match(/GUARDIAN_UNREACHABLE/);
		// Garbage is a 400.
		const junk = await request(
			portOf(a.daemon),
			'POST',
			'/recovery/resolve-guardian',
			{
				uri: 'not a uri'
			}
		);
		expect(junk.status).to.equal(400);

		// The wallet pins the three and boots in quorum mode over bolt8. It
		// hosts no guardian but asks for a listener, which the startup
		// quarantine refuses until its writer lease is confirmed (#933).
		walletDir = tmpDir('wallet');
		pinned = entries;
		walletListen = await freePort();
		wallet = await startDaemon({
			...OFFLINE,
			mnemonic: MNEMONICS[3],
			dataDir: walletDir,
			listenPort: walletListen,
			recoveryMode: 'quorum',
			recoveryGuardians: entries,
			recoveryLeaseCheckIntervalMs: 200,
			onError: (e: IErrorEvent) => walletErrors.push(e)
		});
		const walletPort = portOf(wallet);
		const status = await request(walletPort, 'GET', '/recovery/status');
		expect(status.status).to.equal(200);
		const surface = status.body.result as {
			mode: string;
			state: string;
			guardians: Array<{ guardianId: string; url: string }>;
			node: { gate: string; lastDurableSequence: string } | null;
		};
		expect(surface.mode).to.equal('quorum');
		expect(surface.state).to.equal('running');
		expect(surface.guardians).to.have.length(3);
		expect(
			surface.guardians.every((g) => g.url.startsWith('bolt8://'))
		).to.equal(true);
		await waitFor(async () => {
			const s = await request(walletPort, 'GET', '/recovery/status');
			return (
				(s.body.result as { node: { gate: string } | null }).node?.gate ===
				'confirmed'
			);
		});
		// Ownership confirmed, so the refused listener binds now.
		await waitFor(
			async () =>
				(
					(await request(walletPort, 'GET', '/info')).body.result as {
						listening: boolean;
					}
				).listening === true,
			15_000
		);
		const walletUri = await request(walletPort, 'GET', '/node/uri');
		expect(walletUri.status, JSON.stringify(walletUri.body)).to.equal(200);
		expect((walletUri.body.result as { uri: string }).uri).to.match(
			new RegExp(`:${walletListen}$`)
		);
		const boundInfo = (await request(walletPort, 'GET', '/info')).body
			.result as IListenerInfo;
		expect(boundInfo.listenPort).to.equal(walletListen);
		expect(boundInfo.listenError).to.equal(undefined);
		// The hold was never reported as a failed bind.
		expect(
			walletErrors.filter((e) => e.code === 'LISTEN_FAILED')
		).to.have.length(0);

		// A journaled commit goes durable on the quorum over the sessions.
		const durableBefore = BigInt(
			(
				(await request(walletPort, 'GET', '/recovery/status')).body.result as {
					node: { lastDurableSequence: string };
				}
			).node.lastDurableSequence
		);
		const invoice = await request(walletPort, 'POST', '/invoice/create', {
			amountSats: 1000,
			description: 'guarded by three beignet nodes'
		});
		expect(invoice.body.ok, JSON.stringify(invoice.body)).to.equal(true);
		await waitFor(async () => {
			const s = await request(walletPort, 'GET', '/recovery/status');
			const now = BigInt(
				(s.body.result as { node: { lastDurableSequence: string } }).node
					.lastDurableSequence
			);
			return now > durableBefore;
		});

		// Every host now serves the wallet's set, with one namespace in it.
		for (const host of [a, b, c]) {
			const served = await request(
				portOf(host.daemon),
				'GET',
				'/guardian/status'
			);
			const result = served.body.result as {
				sets: Array<{
					setId: string;
					members: string[];
					namespaces: number;
					bytes: number;
				}>;
				sessions: number;
			};
			expect(result.sets).to.have.length(1);
			expect(result.sets[0].namespaces).to.equal(1);
			expect(result.sets[0].members.sort()).to.deep.equal(
				entries.map((e) => e.slice(0, 64)).sort()
			);
			expect(result.sets[0].bytes).to.be.greaterThan(0);
			expect(result.sessions).to.equal(1);
			expect(
				fs.existsSync(path.join(host.dir, 'guardian', 'sets.json'))
			).to.equal(true);
		}
		// The host never saw the wallet as a peer: the session key was fresh.
		const peersOnA = await request(portOf(a.daemon), 'GET', '/peers');
		const walletInfo = await request(walletPort, 'GET', '/info');
		const walletNodeId = (walletInfo.body.result as { nodeId: string }).nodeId;
		const listed =
			(peersOnA.body.result as Array<{ pubkey: string }> | undefined) ?? [];
		expect(listed.some((p) => p.pubkey === walletNodeId)).to.equal(false);
	});
	it('restores the same seed on a fresh device through the node-hosted guardians and fences the old one', async function (): Promise<void> {
		this.timeout(180_000);
		expect(wallet, 'the previous test booted the wallet').to.not.equal(null);
		const walletPort = portOf(wallet!);

		// The capsule the wallet pushes to storage peers names the three hosts
		// as bolt8 locators (spec 5.4): a seed restore with no configuration
		// would read them back from a peer.
		const nodeSecret = deriveLightningKeysFromMnemonic(
			MNEMONICS[3],
			undefined,
			LnCoinType.REGTEST
		).nodePrivateKey;
		const blob = (
			wallet!.node.getNode() as unknown as { ourPeerStorageBlob: Buffer | null }
		).ourPeerStorageBlob;
		expect(blob, 'a guardian-mode node composes a capsule').to.not.equal(null);
		const capsule = decodeRecoveryCapsuleBlob(blob!, nodeSecret);
		expect(capsule).to.not.equal(null);
		expect(capsule!.guardians.map((g) => g.transports[0].type)).to.deep.equal([
			'bolt8',
			'bolt8',
			'bolt8'
		]);
		expect(
			capsule!.guardians
				.map((g) => `${g.guardianId}@${g.transports[0].url}`)
				.sort()
		).to.deep.equal([...pinned].sort());

		// Device B: same seed, empty database, the same three entries. The
		// hosts hold the namespace, so it boots restore-pending.
		restoredDir = tmpDir('restored');
		restored = await startDaemon({
			...OFFLINE,
			mnemonic: MNEMONICS[3],
			dataDir: restoredDir,
			recoveryMode: 'quorum',
			recoveryGuardians: pinned
		});
		const portB = portOf(restored);
		const held = await request(portB, 'GET', '/info');
		expect(held.status).to.equal(503);
		expect((held.body.error as { code: string }).code).to.equal(
			'NODE_RESTORE_PENDING'
		);
		const pending = await request(portB, 'GET', '/recovery/status');
		expect((pending.body.result as { state: string }).state).to.equal(
			'restore-required'
		);

		const fencedOnA: unknown[] = [];
		wallet!.node.on('recovery:fenced', (data) => fencedOnA.push(data));
		const progress: string[] = [];
		restored.node.on('recovery:restore-progress', (data) =>
			progress.push((data as { type: string }).type)
		);

		const outcome = await request(portB, 'POST', '/recovery/restore', {
			confirm: true
		});
		expect(outcome.body.ok, JSON.stringify(outcome.body)).to.equal(true);
		const report = outcome.body.result as {
			framesApplied: number;
			epoch: string;
		};
		expect(report.framesApplied).to.be.at.least(1);
		expect(report.epoch).to.equal('2');
		expect(progress).to.include('epoch:acquired');
		expect(progress).to.include('restore:complete');
		expect((await request(portB, 'GET', '/info')).status).to.equal(200);
		await waitFor(async () => {
			const s = await request(portB, 'GET', '/recovery/status');
			return (
				(s.body.result as { node: { gate: string } | null }).node?.gate ===
				'confirmed'
			);
		});

		// The takeover fenced the old device through the same hosts.
		await waitFor(async () => {
			const s = await request(walletPort, 'GET', '/recovery/status');
			const result = s.body.result as {
				state: string;
				node: { fenced: boolean } | null;
			};
			return (
				result.state === 'fenced' ||
				result.node?.fenced === true ||
				fencedOnA.length > 0
			);
		}, 60_000);
		// The fence closed the old device's bound listener: it reads fenced,
		// and no URI is handed out for the port nobody answers now.
		await waitFor(
			async () =>
				(
					(await request(walletPort, 'GET', '/info')).body
						.result as IListenerInfo
				).listenError?.state === 'fenced'
		);
		const fencedInfo = (await request(walletPort, 'GET', '/info')).body
			.result as IListenerInfo;
		expect(fencedInfo.listening).to.equal(false);
		expect(fencedInfo.listenPort).to.equal(walletListen);
		expect(fencedInfo.listenError?.port).to.equal(walletListen);
		expect(fencedInfo.listenError?.errno).to.equal(undefined);
		expect((await request(walletPort, 'GET', '/node/uri')).status).to.equal(
			404
		);
		expect(
			walletErrors.filter((e) => e.code === 'LISTEN_FAILED')
		).to.have.length(0);

		// Every host now holds the takeover: the set is still one set, with
		// one namespace, at epoch 2.
		for (const host of hosts as IHost[]) {
			const served = await request(
				portOf(host.daemon),
				'GET',
				'/guardian/status'
			);
			const result = served.body.result as {
				sets: Array<{ namespaces: number }>;
			};
			expect(result.sets).to.have.length(1);
			expect(result.sets[0].namespaces).to.equal(1);
		}
	});
});

describe('Guardian host surface: the guardian-only lane', () => {
	const hosts: Array<IHost | null> = [];

	after(async function (): Promise<void> {
		this.timeout(60_000);
		await stopAll(hosts.splice(0));
	});

	it('keeps serving guardian traffic while its own writer lease is quarantined', async function (): Promise<void> {
		this.timeout(240_000);
		// B and C guard A (with a third guardian that never answers). A holds
		// its lease with two of three, so it confirms; then B and C go away,
		// A restarts quarantined, and must still answer INFO over the lane.
		const b = await startHost(1);
		const c = await startHost(2);
		hosts.push(b, c);
		const resolve = async (uri: string): Promise<string> => {
			const resolved = await request(
				portOf(b.daemon),
				'POST',
				'/recovery/resolve-guardian',
				{ uri }
			);
			expect(resolved.status, JSON.stringify(resolved.body)).to.equal(200);
			return (resolved.body.result as { entry: string }).entry;
		};
		const entryB = await resolve(b.uri);
		const entryC = await resolve(c.uri);
		// A never-answering third member: a valid x-only key at a dead port.
		const deadMember =
			'79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798';
		const entryDead = `${deadMember}@bolt8://${
			b.uri.split('@')[0]
		}@127.0.0.1:1`;

		const dirA = tmpDir('host-a');
		const listenA = await freePort();
		let a = await startDaemon({
			...OFFLINE,
			mnemonic: MNEMONICS[0],
			dataDir: dirA,
			listenPort: listenA,
			guardianServe: true,
			recoveryMode: 'quorum',
			recoveryGuardians: [entryB, entryC, entryDead],
			recoveryLeaseCheckIntervalMs: 200
		});
		const nodeIdA = (
			(await request(portOf(a), 'GET', '/info')).body.result as {
				nodeId: string;
			}
		).nodeId;
		await waitFor(async () => {
			const s = await request(portOf(a), 'GET', '/recovery/status');
			return (
				(s.body.result as { node: { gate: string } | null }).node?.gate ===
				'confirmed'
			);
		});

		// Stop everything, then bring A back alone: its persisted lease boots
		// the node quarantined, because no quorum can confirm it.
		await a.stop();
		await b.daemon.stop();
		await c.daemon.stop();
		a = await startDaemon({
			...OFFLINE,
			mnemonic: MNEMONICS[0],
			dataDir: dirA,
			listenPort: listenA,
			guardianServe: true,
			recoveryMode: 'quorum',
			recoveryGuardians: [entryB, entryC, entryDead],
			recoveryLeaseCheckIntervalMs: 200
		});
		try {
			const quarantined = await request(portOf(a), 'GET', '/recovery/status');
			const view = quarantined.body.result as {
				state: string;
				node: { gate: string } | null;
			};
			expect(view.state).to.equal('running');
			expect(view.node?.gate).to.equal('quarantined');
			// The lane admits the host's bind during quarantine.
			const laneInfo = (await request(portOf(a), 'GET', '/info')).body
				.result as IListenerInfo;
			expect(laneInfo.listening).to.equal(true);
			expect(laneInfo.listenPort).to.equal(listenA);
			expect(laneInfo.listenError).to.equal(undefined);

			// The lane: a stranger's guardian session gets INFO answered.
			const transport = bolt8GuardianTransport();
			try {
				const client = new GuardianClient({
					url: `bolt8://${nodeIdA}@127.0.0.1:${listenA}`,
					guardianSetId: Buffer.alloc(32),
					transport,
					timeoutMs: 10_000
				});
				const info = await client.info();
				expect(info.guardianId.toString('hex')).to.match(/^[0-9a-f]{64}$/);
				const hostView = (await request(portOf(a), 'GET', '/guardian/status'))
					.body.result as {
					serving: boolean;
					sessions: number;
				};
				expect(hostView.serving).to.equal(true);
				expect(hostView.sessions).to.equal(1);
			} finally {
				transport.close();
			}
			// Still quarantined: the lane changed nothing about A's own lease.
			const still = await request(portOf(a), 'GET', '/recovery/status');
			expect(
				(still.body.result as { node: { gate: string } }).node.gate
			).to.equal('quarantined');

			// Without hosting, the quarantine holds A's listeners: reported as
			// held until ownership is confirmed, never as a failed bind.
			await a.stop();
			const errors: IErrorEvent[] = [];
			const wsA = await freePort();
			a = await startDaemon({
				...OFFLINE,
				mnemonic: MNEMONICS[0],
				dataDir: dirA,
				listenPort: listenA,
				websocketPort: wsA,
				recoveryMode: 'quorum',
				recoveryGuardians: [entryB, entryC, entryDead],
				recoveryLeaseCheckIntervalMs: 200,
				onError: (e: IErrorEvent) => errors.push(e)
			});
			const heldInfo = (await request(portOf(a), 'GET', '/info')).body
				.result as IListenerInfo;
			expect(heldInfo.listening).to.equal(false);
			expect(heldInfo.listenPort).to.equal(listenA);
			expect(heldInfo.listenError?.state).to.equal('held');
			expect(heldInfo.listenError?.port).to.equal(listenA);
			expect(heldInfo.listenError?.errno).to.equal(undefined);
			expect(heldInfo.websocketListenError?.state).to.equal('held');
			expect(heldInfo.websocketListenError?.port).to.equal(wsA);
			expect(errors.filter((e) => e.code === 'LISTEN_FAILED')).to.have.length(
				0
			);
			expect((await request(portOf(a), 'GET', '/node/uri')).status).to.equal(
				404
			);
			// A fence means the hold never lifts, and the report says so. The
			// node relays the same event a superseding writer raises.
			a.node.getNode().emit('recovery:fenced', undefined);
			const fencedInfo = (await request(portOf(a), 'GET', '/info')).body
				.result as IListenerInfo;
			expect(fencedInfo.listening).to.equal(false);
			expect(fencedInfo.listenError?.state).to.equal('fenced');
			expect(fencedInfo.websocketListenError?.state).to.equal('fenced');
		} finally {
			await a.stop();
			fs.rmSync(dirA, { recursive: true, force: true });
		}
	});
});

describe('Guardian host surface: a listener held past the gate confirming (issue #933)', () => {
	const hosts: Array<IHost | null> = [];
	const listen = LightningNode.prototype.listen;

	after(async function (): Promise<void> {
		this.timeout(60_000);
		LightningNode.prototype.listen = listen;
		await stopAll(hosts.splice(0));
	});

	it('binds on node:ready when a startup repair still holds it after confirmation', async function (): Promise<void> {
		this.timeout(180_000);
		const b = await startHost(1);
		const c = await startHost(2);
		hosts.push(b, c);
		const resolve = async (uri: string): Promise<string> => {
			const resolved = await request(
				portOf(b.daemon),
				'POST',
				'/recovery/resolve-guardian',
				{ uri }
			);
			expect(resolved.status, JSON.stringify(resolved.body)).to.equal(200);
			return (resolved.body.result as { entry: string }).entry;
		};
		const entries = [
			await resolve(b.uri),
			await resolve(c.uri),
			`79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798@bolt8://${
				b.uri.split('@')[0]
			}@127.0.0.1:1`
		];

		// A startup repair owed at boot keeps refusing the bind (the same
		// STARTUP_QUARANTINE refusal) after the gate confirms, until its
		// receipt; the receipt then drives node:ready. Stand in for it on
		// this wallet's port only.
		const walletListen = await freePort();
		let repairPending = true;
		LightningNode.prototype.listen = async function (
			this: LightningNode,
			port: number,
			host?: string
		): Promise<void> {
			if (port === walletListen && repairPending) {
				throw Object.assign(
					new Error(
						'Startup quarantine: listen is refused until writer ownership is confirmed'
					),
					{ code: 'STARTUP_QUARANTINE' }
				);
			}
			return listen.call(this, port, host);
		};
		const dir = tmpDir('repair-held');
		const errors: IErrorEvent[] = [];
		let wallet: IStartedDaemon | null = null;
		try {
			wallet = await startDaemon({
				...OFFLINE,
				mnemonic: MNEMONICS[3],
				dataDir: dir,
				listenPort: walletListen,
				recoveryMode: 'quorum',
				recoveryGuardians: entries,
				onError: (e: IErrorEvent) => errors.push(e)
			});
			const walletPort = portOf(wallet);
			await waitFor(async () => {
				const s = await request(walletPort, 'GET', '/recovery/status');
				return (
					(s.body.result as { node: { gate: string } | null }).node?.gate ===
					'confirmed'
				);
			});
			// Confirmed, but the repair still holds the listener.
			const heldInfo = (await request(walletPort, 'GET', '/info')).body
				.result as IListenerInfo;
			expect(heldInfo.listening).to.equal(false);
			expect(heldInfo.listenError?.state).to.equal('held');

			repairPending = false;
			wallet.node.getNode().emit('node:ready');
			await waitFor(
				async () =>
					(
						(await request(walletPort, 'GET', '/info')).body
							.result as IListenerInfo
					).listening === true,
				15_000
			);
			const boundInfo = (await request(walletPort, 'GET', '/info')).body
				.result as IListenerInfo;
			expect(boundInfo.listenPort).to.equal(walletListen);
			expect(boundInfo.listenError).to.equal(undefined);
			const uri = await request(walletPort, 'GET', '/node/uri');
			expect(uri.status, JSON.stringify(uri.body)).to.equal(200);
			expect(errors.filter((e) => e.code === 'LISTEN_FAILED')).to.have.length(
				0
			);
		} finally {
			LightningNode.prototype.listen = listen;
			if (wallet) await wallet.stop();
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe('Guardian rotation surface: a wallet moves to a new set with the channels running', () => {
	const hosts: Array<IHost | null> = [];
	let wallet: IStartedDaemon | null = null;
	let walletDir: string | null = null;
	let restored: IStartedDaemon | null = null;
	let restoredDir: string | null = null;

	after(async function (): Promise<void> {
		this.timeout(60_000);
		for (const daemon of [restored, wallet]) {
			if (!daemon) continue;
			try {
				await daemon.stop();
			} catch {
				// Already stopped.
			}
		}
		for (const dir of [restoredDir, walletDir]) {
			if (dir) fs.rmSync(dir, { recursive: true, force: true });
		}
		await stopAll(hosts.splice(0));
	});

	it('rotates one member, keeps journaling, retires the old set, and a restore with the old entries follows the rotation', async function (): Promise<void> {
		this.timeout(240_000);
		hosts.push(
			await startHost(0),
			await startHost(1),
			await startHost(2),
			await startHost(3)
		);
		const [a, b, c, d] = hosts as IHost[];
		const resolve = async (uri: string): Promise<string> => {
			const r = await request(
				portOf(a.daemon),
				'POST',
				'/recovery/resolve-guardian',
				{ uri }
			);
			expect(r.status, JSON.stringify(r.body)).to.equal(200);
			return (r.body.result as { entry: string }).entry;
		};
		const entryA = await resolve(a.uri);
		const entryB = await resolve(b.uri);
		const entryC = await resolve(c.uri);
		const entryD = await resolve(d.uri);
		const oldEntries = [entryA, entryB, entryC];
		const newEntries = [entryB, entryC, entryD];

		walletDir = tmpDir('rotating-wallet');
		wallet = await startDaemon({
			...OFFLINE,
			mnemonic: MNEMONICS[3],
			dataDir: walletDir,
			recoveryMode: 'quorum',
			recoveryGuardians: oldEntries,
			recoveryLeaseCheckIntervalMs: 200
		});
		const walletPort = portOf(wallet);
		const status = async (port: number): Promise<Record<string, unknown>> =>
			(await request(port, 'GET', '/recovery/status')).body.result as Record<
				string,
				unknown
			>;
		await waitFor(
			async () =>
				(await status(walletPort)).node !== null &&
				((await status(walletPort)).node as { gate: string }).gate ===
					'confirmed'
		);
		const before = await status(walletPort);
		expect(before.generation).to.equal('1');
		expect(before.configuredSetStale).to.equal(false);
		const invoice1 = await request(walletPort, 'POST', '/invoice/create', {
			amountSats: 1000,
			description: 'before rotation'
		});
		expect(invoice1.body.ok).to.equal(true);
		await waitFor(
			async () =>
				BigInt(
					((await status(walletPort)).node as { lastDurableSequence: string })
						.lastDurableSequence
				) >= 1n
		);
		const durableBefore = BigInt(
			((await status(walletPort)).node as { lastDurableSequence: string })
				.lastDurableSequence
		);

		// Refusals first: no confirm, wrong count, the same set.
		const unconfirmed = await request(
			walletPort,
			'POST',
			'/recovery/rotate-guardians',
			{ guardians: newEntries }
		);
		expect(unconfirmed.status).to.equal(400);
		const sameSet = await request(
			walletPort,
			'POST',
			'/recovery/rotate-guardians',
			{ guardians: oldEntries, confirm: true }
		);
		expect(sameSet.status, JSON.stringify(sameSet.body)).to.equal(400);

		// The rotation: A out, D in.
		const progress: string[] = [];
		wallet.node.on('recovery:rotation-progress', (data) =>
			progress.push((data as { type: string }).type)
		);
		const rotatedEvents: unknown[] = [];
		wallet.node.on('recovery:rotated', (data) => rotatedEvents.push(data));
		const rotated = await request(
			walletPort,
			'POST',
			'/recovery/rotate-guardians',
			{ guardians: newEntries, confirm: true }
		);
		expect(rotated.status, JSON.stringify(rotated.body)).to.equal(200);
		const result = rotated.body.result as {
			generation: string;
			guardians: Array<{ guardianId: string }>;
			retired: number;
		};
		expect(result.generation).to.equal('2');
		expect(result.guardians.map((g) => g.guardianId).sort()).to.deep.equal(
			newEntries.map((e) => e.slice(0, 64)).sort()
		);
		expect(result.retired).to.be.greaterThan(0);
		expect(progress).to.include('rotation:registered');
		expect(progress).to.include('rotation:switched');
		expect(progress).to.include('rotation:retired');
		expect(rotatedEvents).to.have.length(1);

		const after = await status(walletPort);
		expect(after.generation).to.equal('2');
		expect(after.configuredSetStale).to.equal(true);
		expect(
			(after.guardians as Array<{ guardianId: string }>)
				.map((g) => g.guardianId)
				.sort()
		).to.deep.equal(newEntries.map((e) => e.slice(0, 64)).sort());
		expect(
			(
				after.rotation as {
					inProgress: boolean;
					pending: boolean;
					retirePending: boolean;
				}
			).inProgress
		).to.equal(false);
		expect((after.rotation as { pending: boolean }).pending).to.equal(false);
		expect(
			(after.rotation as { retirePending: boolean }).retirePending
		).to.equal(false);
		expect((after.node as { gate: string }).gate).to.equal('confirmed');

		// Journaling continues on the new set: a commit goes durable there.
		const invoice2 = await request(walletPort, 'POST', '/invoice/create', {
			amountSats: 2000,
			description: 'after rotation'
		});
		expect(invoice2.body.ok).to.equal(true);
		await waitFor(
			async () =>
				BigInt(
					((await status(walletPort)).node as { lastDurableSequence: string })
						.lastDurableSequence
				) > durableBefore
		);

		// D serves the set now; A's namespace is retired with the rotation attached.
		const dView = (await request(portOf(d.daemon), 'GET', '/guardian/status'))
			.body.result as { sets: Array<{ namespaces: number }> };
		expect(dView.sets).to.have.length(1);
		expect(dView.sets[0].namespaces).to.equal(1);
		const oldIds = oldEntries.map((e) => Buffer.from(e.slice(0, 64), 'hex'));
		const oldSetId = computeGuardianSetId({
			...CRASH_V1_PROFILE,
			guardianIds: oldIds
		});
		const probe = bolt8GuardianTransport();
		try {
			const client = new GuardianClient({
				url: entryA.slice(65),
				guardianSetId: oldSetId,
				transport: probe,
				timeoutMs: 10_000
			});
			const recoveryId = deriveRecoveryRoot(
				deriveLightningKeysFromMnemonic(
					MNEMONICS[3],
					undefined,
					LnCoinType.REGTEST
				).nodePrivateKey
			).recoveryId;
			const head = await client.getHead(recoveryId);
			expect(head.status).to.equal(GuardianStatus.OK);
			expect(head.rotation, 'A holds the rotation').to.not.equal(undefined);
			expect(head.rotation!.generation).to.equal(2n);
		} finally {
			probe.close();
		}

		// A fresh device with the OLD entries follows the rotation to the live set and restores there.
		restoredDir = tmpDir('rotated-restore');
		restored = await startDaemon({
			...OFFLINE,
			mnemonic: MNEMONICS[3],
			dataDir: restoredDir,
			recoveryMode: 'quorum',
			recoveryGuardians: oldEntries
		});
		const restoredPort = portOf(restored);
		const pending = await status(restoredPort);
		expect(pending.state).to.equal('restore-required');
		expect(
			(pending.rotation as { followed: { generation: string } | null }).followed
				?.generation
		).to.equal('2');
		expect(
			(pending.guardians as Array<{ guardianId: string }>)
				.map((g) => g.guardianId)
				.sort()
		).to.deep.equal(newEntries.map((e) => e.slice(0, 64)).sort());
		const outcome = await request(restoredPort, 'POST', '/recovery/restore', {
			confirm: true
		});
		expect(outcome.body.ok, JSON.stringify(outcome.body)).to.equal(true);
		expect((outcome.body.result as { epoch: string }).epoch).to.equal('2');
		await waitFor(
			async () =>
				((await status(restoredPort)).node as { gate: string } | null)?.gate ===
				'confirmed'
		);
		expect((await status(restoredPort)).generation).to.equal('2');

		// The rotated wallet is the old device now: the takeover fences it.
		await waitFor(async () => {
			const s = await status(walletPort);
			return (
				s.state === 'fenced' ||
				(s.node as { fenced: boolean } | null)?.fenced === true
			);
		}, 60_000);

		// And a capsule from a LATER generation fences the restored device too
		// (wire 5.9): another device rotated the namespace away from it.
		const nodeSecret = deriveLightningKeysFromMnemonic(
			MNEMONICS[3],
			undefined,
			LnCoinType.REGTEST
		).nodePrivateKey;
		const blob = (
			restored.node.getNode() as unknown as {
				ourPeerStorageBlob: Buffer | null;
			}
		).ourPeerStorageBlob;
		expect(blob).to.not.equal(null);
		const capsule = decodeRecoveryCapsuleBlob(blob!, nodeSecret);
		expect(capsule!.generation).to.equal(2n);
		const later = encryptRecoveryCapsule(
			{ ...capsule!, generation: 3n },
			nodeSecret
		);
		restored.node
			.getNode()
			.emit('peer_storage:retrieved', '02' + 'a1'.repeat(32), later);
		await waitFor(async () => {
			const s = await status(restoredPort);
			return (
				s.state === 'fenced' ||
				(s.node as { fenced: boolean } | null)?.fenced === true
			);
		});
	});
});

describe('Guardian rotation surface: a wallet that has journaled nothing yet (issue #862)', () => {
	/** Wallets of their own, so each test registers a namespace of its own. */
	const UNUSED_WALLETS = [
		'scheme spot photo card baby mountain device kick cradle pact join borrow',
		'ozone drill grab fiber curtain grace pudding thank cruise elder eight picnic',
		'elegant toe obey brand car resemble awesome alert silk health recipe retreat'
	];
	const hosts: Array<IHost | null> = [];
	const wallets: Array<{ daemon: IStartedDaemon | null; dir: string }> = [];
	let oldEntries: string[] = [];
	let newEntries: string[] = [];

	const status = async (port: number): Promise<Record<string, unknown>> =>
		(await request(port, 'GET', '/recovery/status')).body.result as Record<
			string,
			unknown
		>;
	const durable = async (port: number): Promise<bigint> =>
		BigInt(
			((await status(port)).node as { lastDurableSequence: string })
				.lastDurableSequence
		);
	const confirmed = async (port: number): Promise<boolean> =>
		((await status(port)).node as { gate: string } | null)?.gate ===
		'confirmed';
	const idsOf = (entries: string[]): string[] =>
		entries.map((e) => e.slice(0, 64)).sort();

	/** What a refused rotation on 0.21.x left behind: an intent over a store with no frames. */
	const plantIntent = (
		dir: string,
		mnemonic: string,
		entries: Array<{ guardianId: string; url: string }>
	): void => {
		const storage = new SqliteStorage(path.join(dir, 'regtest.db'), undefined, {
			encryptionKey: deriveStorageKey(bip39.mnemonicToSeedSync(mnemonic))
		});
		storage.open();
		try {
			expect(storage.loadRecoveryFrames!()).to.have.length(0);
			storage.setRecoveryMeta!(
				ROTATION_META_KEYS.pending,
				JSON.stringify({ version: 1, generation: '2', entries })
			);
		} finally {
			storage.close();
		}
	};

	const startWallet = async (
		mnemonic: string,
		dir: string
	): Promise<IStartedDaemon> =>
		startDaemon({
			...OFFLINE,
			mnemonic,
			dataDir: dir,
			recoveryMode: 'quorum',
			recoveryGuardians: oldEntries,
			recoveryLeaseCheckIntervalMs: 200
		});

	before(async function (): Promise<void> {
		this.timeout(120_000);
		hosts.push(
			await startHost(0),
			await startHost(1),
			await startHost(2),
			await startHost(3)
		);
		const [a, b, c, d] = hosts as IHost[];
		const resolve = async (uri: string): Promise<string> => {
			const r = await request(
				portOf(a.daemon),
				'POST',
				'/recovery/resolve-guardian',
				{ uri }
			);
			expect(r.status, JSON.stringify(r.body)).to.equal(200);
			return (r.body.result as { entry: string }).entry;
		};
		const [entryA, entryB, entryC, entryD] = [
			await resolve(a.uri),
			await resolve(b.uri),
			await resolve(c.uri),
			await resolve(d.uri)
		];
		oldEntries = [entryA, entryB, entryC];
		newEntries = [entryB, entryC, entryD];
	});

	after(async function (): Promise<void> {
		this.timeout(60_000);
		for (const wallet of wallets.splice(0)) {
			try {
				await wallet.daemon?.stop();
			} catch {
				// Already stopped.
			}
			fs.rmSync(wallet.dir, { recursive: true, force: true });
		}
		await stopAll(hosts.splice(0));
	});

	it('rotates a wallet with no journal entries, then journals its first entry on the new set', async function (): Promise<void> {
		this.timeout(240_000);
		const wallet = {
			daemon: null as IStartedDaemon | null,
			dir: tmpDir('unused-rotate')
		};
		wallets.push(wallet);
		wallet.daemon = await startWallet(UNUSED_WALLETS[0], wallet.dir);
		const port = portOf(wallet.daemon);
		await waitFor(() => confirmed(port));
		// The literal report: nothing durable yet, and the rotation right away.
		expect(await durable(port)).to.equal(0n);

		const rotated = await request(port, 'POST', '/recovery/rotate-guardians', {
			guardians: newEntries,
			confirm: true
		});
		expect(rotated.status, JSON.stringify(rotated.body)).to.equal(200);
		const result = rotated.body.result as {
			generation: string;
			retired: number;
		};
		expect(result.generation).to.equal('2');
		expect(result.retired).to.be.greaterThan(0);

		const after = await status(port);
		expect(after.generation).to.equal('2');
		const rotation = after.rotation as {
			inProgress: boolean;
			pending: boolean;
			retirePending: boolean;
		};
		expect(rotation.pending).to.equal(false);
		expect(rotation.inProgress).to.equal(false);
		expect(rotation.retirePending).to.equal(false);
		expect(
			idsOf(
				(after.guardians as Array<{ guardianId: string }>).map(
					(g) => g.guardianId
				)
			)
		).to.deep.equal(idsOf(newEntries));

		// And the first durable write lands, on the new set.
		const invoice = await request(port, 'POST', '/invoice/create', {
			amountSats: 1000,
			description: 'first entry after rotating'
		});
		expect(invoice.body.ok, JSON.stringify(invoice.body)).to.equal(true);
		await waitFor(async () => (await durable(port)) >= 1n);
	});

	it('an intent left on a frame-less wallet by 0.21.x resumes on restart, and the first entry lands on the new set', async function (): Promise<void> {
		this.timeout(240_000);
		const mnemonic = UNUSED_WALLETS[1];
		const wallet = {
			daemon: null as IStartedDaemon | null,
			dir: tmpDir('unused-resume')
		};
		wallets.push(wallet);
		wallet.daemon = await startWallet(mnemonic, wallet.dir);
		await waitFor(() => confirmed(portOf(wallet.daemon!)));
		expect(await durable(portOf(wallet.daemon))).to.equal(0n);
		await wallet.daemon.stop();
		wallet.daemon = null;

		plantIntent(
			wallet.dir,
			mnemonic,
			newEntries.map((e) => ({ guardianId: e.slice(0, 64), url: e.slice(65) }))
		);

		wallet.daemon = await startWallet(mnemonic, wallet.dir);
		const port = portOf(wallet.daemon);
		// The gate confirms on the outgoing set and the rotation resumes by
		// itself: no request names the new set.
		await waitFor(async () => {
			const s = await status(port);
			const rotation = s.rotation as {
				pending: boolean;
				retirePending: boolean;
			};
			return (
				s.generation === '2' && !rotation.pending && !rotation.retirePending
			);
		}, 60_000);
		expect(
			idsOf(
				((await status(port)).guardians as Array<{ guardianId: string }>).map(
					(g) => g.guardianId
				)
			)
		).to.deep.equal(idsOf(newEntries));

		const invoice = await request(port, 'POST', '/invoice/create', {
			amountSats: 1000,
			description: 'first entry after the resumed rotation'
		});
		expect(invoice.body.ok, JSON.stringify(invoice.body)).to.equal(true);
		await waitFor(async () => (await durable(port)) >= 1n);
	});

	it('an intent that cannot resume stays pending, and the first entry still goes durable', async function (): Promise<void> {
		this.timeout(240_000);
		const mnemonic = UNUSED_WALLETS[2];
		const wallet = {
			daemon: null as IStartedDaemon | null,
			dir: tmpDir('unused-pending')
		};
		wallets.push(wallet);
		wallet.daemon = await startWallet(mnemonic, wallet.dir);
		await waitFor(() => confirmed(portOf(wallet.daemon!)));
		expect(await durable(portOf(wallet.daemon))).to.equal(0n);
		await wallet.daemon.stop();
		wallet.daemon = null;

		// The new set at addresses nothing answers: the resume can never
		// register it, so the intent is pending for the whole test.
		plantIntent(
			wallet.dir,
			mnemonic,
			newEntries.map((e) => ({
				guardianId: e.slice(0, 64),
				url: e.slice(65).replace(/:\d+$/, ':1')
			}))
		);

		wallet.daemon = await startWallet(mnemonic, wallet.dir);
		const port = portOf(wallet.daemon);
		await waitFor(() => confirmed(port));
		const invoice = await request(port, 'POST', '/invoice/create', {
			amountSats: 1000,
			description: 'first entry beside a pending rotation'
		});
		expect(invoice.body.ok, JSON.stringify(invoice.body)).to.equal(true);
		await waitFor(async () => (await durable(port)) >= 1n);

		// The resume ran, was refused, and left the intent pending.
		await waitFor(async () => {
			const rotation = (await status(port)).rotation as {
				inProgress: boolean;
				lastEvent: { type: string } | null;
			};
			return rotation.lastEvent !== null && !rotation.inProgress;
		}, 60_000);
		const after = await status(port);
		expect(after.generation).to.equal('1');
		expect((after.rotation as { pending: boolean }).pending).to.equal(true);
		expect(Number(await durable(port))).to.be.at.least(1);
	});
});
