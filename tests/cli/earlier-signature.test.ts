/**
 * Issue #2248, d: the routes, the daemon handlers, the node methods, the
 * OpenAPI entries and the CLI commands of the export and the import of the
 * earlier funding's signature.
 *
 * A daemon starts offline, as conversion-start.test.ts starts one, and the
 * engine's `exportEarlierSignature` and `importEarlierSignature` are stubbed
 * on `daemon.node.node`, so each case reaches the node method and the
 * handler with an answer it chooses. The CLI cases spawn the built CLI
 * against that daemon; the engine's own checks are pinned in
 * tests/lightning/splice-adopted-conflict-import.test.ts.
 */

import { expect } from 'chai';
import { spawn } from 'child_process';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { AddressInfo } from 'net';
import { ApiScope, ROUTE_SCOPES, scopesAllowRoute } from '../../src/cli/auth';
import { IStartedDaemon, startDaemon } from '../../src/cli/daemon';
import { getOpenApiSpec } from '../../src/cli/openapi';
import { ROUTES } from '../../src/cli/routes';
import { assertDistCliFresh, DIST_CLI } from './helpers/dist-cli';

const MNEMONIC =
	'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';

const CHANNEL = 'cd'.repeat(32);
const UNKNOWN = 'ab'.repeat(32);
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const EXPORT_ROUTE = '/channel/export-earlier-signature';
const IMPORT_ROUTE = '/channel/import-earlier-signature';
const IMPORT = 'Cannot import the earlier funding signature: ';
const EXPORT = 'Cannot export the earlier funding signature: ';

const FILE = {
	version: 1,
	channelId: CHANNEL,
	commitmentSignature: '11'.repeat(64),
	htlcSignatures: ['22'.repeat(64)],
	remoteCommitmentNumber: '4',
	lastSentWasRevoke: true,
	fundingPubkey: '02' + '33'.repeat(32)
};

interface IEngineCall {
	channelId: string;
	file?: unknown;
	operator?: unknown;
}

function request(
	port: number,
	route: string,
	body: Record<string, unknown>
): Promise<{ status: number; body: Record<string, unknown> }> {
	return new Promise((resolve, reject): void => {
		const payload = JSON.stringify(body);
		const req = http.request(
			{
				hostname: '127.0.0.1',
				port,
				path: route,
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					'Content-Length': Buffer.byteLength(payload)
				}
			},
			(res): void => {
				const chunks: Buffer[] = [];
				res.on('data', (chunk: Buffer): number => chunks.push(chunk));
				res.on('end', (): void => {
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
		req.end(payload);
	});
}

function runCli(
	home: string,
	args: string[]
): Promise<{ stdout: string; code: number | null }> {
	return new Promise((resolve, reject): void => {
		const child = spawn(process.execPath, [DIST_CLI, ...args], {
			cwd: REPO_ROOT,
			env: { ...process.env, HOME: home },
			stdio: ['ignore', 'pipe', 'pipe']
		});
		let stdout = '';
		child.stdout.on('data', (chunk: Buffer): void => {
			stdout += chunk.toString();
		});
		child.stderr.on('data', (): void => {
			// Drained so a chatty child cannot block on a full pipe.
		});
		child.on('error', reject);
		child.on('close', (code): void => resolve({ stdout, code }));
	});
}

const errorOf = (body: Record<string, unknown>): Record<string, unknown> =>
	(body.error ?? {}) as Record<string, unknown>;

describe('The earlier signature export and import: routes, handlers, OpenAPI and CLI (issue #2248, d)', function () {
	// The CLI cases spawn the build; the daemon boots offline.
	this.timeout(120_000);

	const dataDir = fs.mkdtempSync(
		path.join(os.tmpdir(), 'beignet-earlier-signature-')
	);
	const home = fs.mkdtempSync(path.join(os.tmpdir(), 'beignet-cli-home-'));
	let daemon: IStartedDaemon;
	let port: number;
	const calls: IEngineCall[] = [];
	let exportAnswer: () => unknown;
	let importAnswer: () => unknown;

	const engine = (): Record<string, unknown> =>
		(daemon.node as unknown as { node: Record<string, unknown> }).node;

	before(async (): Promise<void> => {
		daemon = await startDaemon({
			electrumHost: '127.0.0.1',
			electrumPort: 65529,
			electrumTls: false,
			rapidGossipSync: false,
			autoGossipSync: false,
			logLevel: 'silent',
			network: 'regtest',
			mnemonic: MNEMONIC,
			daemonPort: 0,
			dataDir
		});
		port = (daemon.server.address() as AddressInfo).port;
		fs.mkdirSync(path.join(home, '.beignet'), { recursive: true });
		fs.writeFileSync(
			path.join(home, '.beignet', 'daemon.pid'),
			JSON.stringify({ pid: process.pid, port })
		);
	});

	beforeEach((): void => {
		calls.length = 0;
		exportAnswer = (): unknown => ({ ok: true, file: FILE });
		importAnswer = (): unknown => ({
			ok: true,
			imported: true,
			exit: 'earlier-funding-close',
			localCommitmentNumber: 4n,
			redriven: false
		});
		const e = engine();
		e.exportEarlierSignature = (id: Buffer): unknown => {
			calls.push({ channelId: Buffer.from(id).toString('hex') });
			return exportAnswer();
		};
		e.importEarlierSignature = async (
			id: Buffer,
			file: unknown,
			operator: unknown
		): Promise<unknown> => {
			calls.push({
				channelId: Buffer.from(id).toString('hex'),
				file,
				operator
			});
			return importAnswer();
		};
	});

	afterEach((): void => {
		const e = engine();
		delete e.exportEarlierSignature;
		delete e.importEarlierSignature;
	});

	after(async (): Promise<void> => {
		await daemon?.stop();
		fs.rmSync(dataDir, { recursive: true, force: true });
		fs.rmSync(home, { recursive: true, force: true });
	});

	it('E1. both routes are in ROUTES, admin only, with no idempotency key, after the rebroadcast', () => {
		const at = ROUTES.findIndex((r) => r.path === '/channel/rebroadcast-close');
		expect(
			ROUTES.slice(at + 1, at + 3).map((r) => ({
				method: r.method,
				path: r.path,
				scopes: r.scopes,
				idempotent: r.idempotent
			}))
		).to.deep.equal([
			{ method: 'POST', path: EXPORT_ROUTE, scopes: [], idempotent: undefined },
			{ method: 'POST', path: IMPORT_ROUTE, scopes: [], idempotent: undefined }
		]);
		for (const route of [EXPORT_ROUTE, IMPORT_ROUTE]) {
			const key = 'POST ' + route;
			expect(ROUTE_SCOPES[key], key).to.deep.equal([]);
			for (const scope of ['readonly', 'invoice'] as ApiScope[])
				expect(
					scopesAllowRoute(new Set<ApiScope>([scope]), key),
					`${key} ${scope}`
				).to.equal(false);
		}
	});

	it('E2. the export handler: the file as the result, an unknown channel 404, a refusal 409, a missing or malformed id 400', async () => {
		const ok = await request(port, EXPORT_ROUTE, { channelId: CHANNEL });
		expect(ok.status).to.equal(200);
		expect(ok.body).to.deep.equal({ ok: true, result: FILE });
		expect(calls).to.deep.equal([{ channelId: CHANNEL }]);

		exportAnswer = (): unknown => ({
			ok: false,
			error: `Channel not found: ${UNKNOWN}`,
			code: 'CHANNEL_NOT_FOUND'
		});
		const missing = await request(port, EXPORT_ROUTE, { channelId: UNKNOWN });
		expect(missing.status).to.equal(404);
		expect(errorOf(missing.body)).to.deep.include({
			code: 'CHANNEL_NOT_FOUND',
			message: `Channel not found: ${UNKNOWN}`
		});

		const text = EXPORT + 'no commitment signature was sent on this channel';
		exportAnswer = (): unknown => ({ ok: false, error: text });
		const refused = await request(port, EXPORT_ROUTE, { channelId: CHANNEL });
		expect(refused.status).to.equal(409);
		expect(errorOf(refused.body)).to.deep.include({
			code: 'EARLIER_SIGNATURE_EXPORT_REFUSED',
			message: text
		});

		calls.length = 0;
		const none = await request(port, EXPORT_ROUTE, {});
		expect(none.status).to.equal(400);
		expect(errorOf(none.body)).to.deep.include({
			code: 'INVALID_PARAMS',
			message: 'channelId required'
		});
		const bad = await request(port, EXPORT_ROUTE, { channelId: 'zz' });
		expect(bad.status).to.equal(400);
		expect(errorOf(bad.body)).to.deep.include({ code: 'INVALID_PARAMS' });
		expect(calls, 'the engine is not asked').to.deep.equal([]);
	});

	it('E3. the import handler: the file and only the operator values given reach the engine; the answer; each refusal and its status', async () => {
		const res = await request(port, IMPORT_ROUTE, {
			channelId: CHANNEL,
			file: FILE,
			earlierFundingSatoshis: 1_000_000,
			localOffsetMsat: '-100000000'
		});
		expect(res.status).to.equal(200);
		expect(res.body).to.deep.equal({
			ok: true,
			result: {
				imported: true,
				exit: 'earlier-funding-close',
				localCommitmentNumber: '4',
				redriven: false
			}
		});
		await request(port, IMPORT_ROUTE, { channelId: CHANNEL, file: FILE });
		expect(calls).to.deep.equal([
			{
				channelId: CHANNEL,
				file: FILE,
				operator: {
					earlierFundingSatoshis: 1_000_000,
					localOffsetMsat: '-100000000'
				}
			},
			{ channelId: CHANNEL, file: FILE, operator: {} }
		]);

		for (const [answer, status, code] of [
			[
				{
					ok: false,
					error: `Channel not found: ${UNKNOWN}`,
					code: 'CHANNEL_NOT_FOUND'
				},
				404,
				'CHANNEL_NOT_FOUND'
			],
			[
				{
					ok: false,
					error: IMPORT + 'the chain watcher did not start in this run',
					code: 'FUNDINGS_UNREAD'
				},
				503,
				'CHAIN_NOT_SYNCED'
			],
			[
				{ ok: false, error: IMPORT + 'its signature is already kept' },
				409,
				'EARLIER_SIGNATURE_IMPORT_REFUSED'
			]
		] as const) {
			importAnswer = (): unknown => answer;
			const r = await request(port, IMPORT_ROUTE, {
				channelId: CHANNEL,
				file: FILE
			});
			expect(r.status, code).to.equal(status);
			expect(errorOf(r.body), code).to.deep.include({
				code,
				message: answer.error
			});
		}
		calls.length = 0;
		const none = await request(port, IMPORT_ROUTE, { file: FILE });
		expect(none.status).to.equal(400);
		expect(errorOf(none.body)).to.deep.include({
			code: 'INVALID_PARAMS',
			message: 'channelId required'
		});
		expect(calls).to.deep.equal([]);
	});

	it('E4. the OpenAPI document has both operations with their bodies and answers', () => {
		const spec = getOpenApiSpec() as {
			paths: Record<
				string,
				{
					post: {
						summary: string;
						requestBody: {
							content: {
								'application/json': {
									schema: {
										properties: Record<string, unknown>;
										required: string[];
									};
								};
							};
						};
						responses: Record<
							string,
							{
								content: {
									'application/json': {
										schema: { properties: { result: { required: string[] } } };
									};
								};
							}
						>;
					};
				}
			>;
		};
		const exp = spec.paths[EXPORT_ROUTE].post;
		expect(exp.summary).to.include('commitment_signed');
		// The envelope's result.
		expect(
			exp.responses['200'].content['application/json'].schema.properties.result
				.required
		).to.deep.equal(Object.keys(FILE));
		const imp = spec.paths[IMPORT_ROUTE].post;
		const body = imp.requestBody.content['application/json'].schema;
		expect(Object.keys(body.properties)).to.deep.equal([
			'channelId',
			'file',
			'earlierFundingSatoshis',
			'localOffsetMsat'
		]);
		expect(body.required).to.deep.equal(['channelId', 'file']);
		expect(
			imp.responses['200'].content['application/json'].schema.properties.result
				.required
		).to.deep.equal(['imported', 'exit', 'localCommitmentNumber', 'redriven']);
		expect(imp.summary).to.include('next block');
	});

	describe('E5. the CLI commands', () => {
		before(assertDistCliFresh);

		it('E5a. --help names both commands and the export hazard', async () => {
			const { stdout, code } = await runCli(home, ['--help']);
			expect(code).to.equal(0);
			expect(stdout).to.include(
				'channel export-earlier-signature <id> [--offline] [--out <file>]'
			);
			expect(stdout).to.include(
				'channel import-earlier-signature <id> <file> [--earlier-funding-sats N]'
			);
			expect(stdout).to.include('sends on the channel replaces it');
		});

		it('E5b. the export prints the result, and --out writes the export alone, readable only by the owner', async () => {
			const printed = await runCli(home, [
				'channel',
				'export-earlier-signature',
				CHANNEL
			]);
			expect(printed.code).to.equal(0);
			expect(JSON.parse(printed.stdout)).to.deep.equal({
				ok: true,
				result: FILE
			});
			const out = path.join(home, 'earlier.json');
			const written = await runCli(home, [
				'channel',
				'export-earlier-signature',
				CHANNEL,
				'--out',
				out
			]);
			expect(written.code).to.equal(0);
			expect(JSON.parse(written.stdout)).to.deep.equal({
				ok: true,
				result: { written: out }
			});
			expect(JSON.parse(fs.readFileSync(out, 'utf8'))).to.deep.equal(FILE);
			if (process.platform !== 'win32') {
				expect(fs.statSync(out).mode & 0o777).to.equal(0o600);
			}
			expect(calls).to.deep.equal([
				{ channelId: CHANNEL },
				{ channelId: CHANNEL }
			]);
			const text = EXPORT + 'taproot channels are not covered';
			exportAnswer = (): unknown => ({ ok: false, error: text });
			const refused = await runCli(home, [
				'channel',
				'export-earlier-signature',
				CHANNEL,
				'--out',
				path.join(home, 'never.json')
			]);
			expect(refused.code).to.equal(1);
			expect(errorOf(JSON.parse(refused.stdout))).to.deep.include({
				code: 'EARLIER_SIGNATURE_EXPORT_REFUSED',
				message: text
			});
			expect(fs.existsSync(path.join(home, 'never.json'))).to.equal(false);
		});

		it('E5c. the import reads the file and posts it with the operator flags beside it, never in it', async () => {
			const file = path.join(home, 'import.json');
			fs.writeFileSync(file, JSON.stringify(FILE));
			const plain = await runCli(home, [
				'channel',
				'import-earlier-signature',
				CHANNEL,
				file
			]);
			expect(plain.code).to.equal(0);
			expect(JSON.parse(plain.stdout)).to.deep.equal({
				ok: true,
				result: {
					imported: true,
					exit: 'earlier-funding-close',
					localCommitmentNumber: '4',
					redriven: false
				}
			});
			const flagged = await runCli(home, [
				'channel',
				'import-earlier-signature',
				CHANNEL,
				file,
				'--earlier-funding-sats',
				'1000000',
				'--local-offset-msat',
				'-100000000',
				'--api-key',
				'whatever'
			]);
			expect(flagged.code).to.equal(0);
			// Not a whole number: sent as given, for the engine to refuse.
			await runCli(home, [
				'channel',
				'import-earlier-signature',
				CHANNEL,
				file,
				'--earlier-funding-sats',
				'1e6'
			]);
			expect(calls).to.deep.equal([
				{ channelId: CHANNEL, file: FILE, operator: {} },
				{
					channelId: CHANNEL,
					file: FILE,
					operator: {
						earlierFundingSatoshis: 1_000_000,
						localOffsetMsat: '-100000000'
					}
				},
				{
					channelId: CHANNEL,
					file: FILE,
					operator: { earlierFundingSatoshis: '1e6' }
				}
			]);
		});

		it('E5d. an unreadable or non-JSON file, or a missing argument, is refused before the daemon is asked', async () => {
			const notJson = path.join(home, 'not.json');
			fs.writeFileSync(notJson, 'not json');
			for (const args of [
				[CHANNEL, path.join(home, 'absent.json')],
				[CHANNEL, notJson]
			]) {
				const r = await runCli(home, [
					'channel',
					'import-earlier-signature',
					...args
				]);
				expect(r.code).to.equal(1);
				const err = errorOf(JSON.parse(r.stdout));
				expect(err.code).to.equal('INVALID_PARAMS');
				expect(String(err.message)).to.match(/^Cannot read the export file: /);
			}
			const usage = await runCli(home, [
				'channel',
				'import-earlier-signature',
				CHANNEL
			]);
			expect(usage.code).to.equal(1);
			expect(String(errorOf(JSON.parse(usage.stdout)).message)).to.match(
				/^Usage: beignet channel import-earlier-signature <id> <file>/
			);
			expect(calls).to.deep.equal([]);
		});

		it('E5e. --offline boots the wallet itself under the daemon instance lock, so a running daemon refuses both commands', async () => {
			// The offline boot reads the wallet from config.json; this daemon
			// holds the regtest lock of that data directory.
			fs.writeFileSync(
				path.join(home, '.beignet', 'config.json'),
				JSON.stringify({
					mnemonic: MNEMONIC,
					network: 'regtest',
					dataDir,
					electrumHost: '127.0.0.1',
					electrumPort: 65529,
					electrumTls: false
				})
			);
			const file = path.join(home, 'offline.json');
			fs.writeFileSync(file, JSON.stringify(FILE));
			try {
				for (const args of [
					['export-earlier-signature', CHANNEL, '--offline'],
					['import-earlier-signature', CHANNEL, file, '--offline']
				]) {
					const r = await runCli(home, ['channel', ...args]);
					expect(r.code, args[0]).to.equal(1);
					const lines = r.stdout.trim().split('\n');
					expect(lines, r.stdout).to.have.length(1);
					const err = errorOf(JSON.parse(lines[0]));
					expect(err.code, args[0]).to.equal('INSTANCE_ALREADY_RUNNING');
					expect(String(err.message)).to.include('drop --offline');
				}
			} finally {
				fs.rmSync(path.join(home, '.beignet', 'config.json'), { force: true });
			}
			expect(calls, 'the daemon is not asked').to.deep.equal([]);
		});
	});
});
