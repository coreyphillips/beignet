/**
 * #2151 Step 6d, contract section 15 L1 to L7 (sections 9 and 12.1 as
 * amended by v1.1: no `replaces`, the repeat's one sentence, N2's
 * walletHeld row): `channel conversion-bump`, its route, its error code,
 * its OpenAPI entry and its README lines.
 *
 * A daemon starts offline, as conversion-cancel.test.ts starts one, and
 * the engine's `getChannel` and `bumpConversion` are stubbed on
 * `daemon.node.node`, so each case reaches the node method and the
 * handler with an answer it chooses. The CLI cases spawn the built CLI
 * against that daemon.
 *
 * Unwritten code is reached through narrow casts that fail with "not
 * implemented: <name>": `BeignetNode.bumpConversion`. The new error code
 * and every text are literals.
 */

import { expect } from 'chai';
import { spawn } from 'child_process';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { AddressInfo } from 'net';
import { ApiScope, ROUTE_SCOPES, scopesAllowRoute } from '../../src/cli/auth';
import { BeignetError } from '../../src/cli/errors';
import { BeignetNode } from '../../src/cli/beignet-node';
import {
	IStartedDaemon,
	startDaemon,
	statusForErrorCode
} from '../../src/cli/daemon';
import { getOpenApiSpec } from '../../src/cli/openapi';
import { ROUTES } from '../../src/cli/routes';
import { assertDistCliFresh, DIST_CLI } from './helpers/dist-cli';

const MNEMONIC =
	'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';

const CHANNEL = 'cd'.repeat(32);
const UNKNOWN = 'ab'.repeat(32);
const ROUTE = '/channel/conversion-bump';
const REFUSED = 'CONVERSION_BUMP_REFUSED';
const REPO_ROOT = path.resolve(__dirname, '..', '..');

const INVALID = 'Asset conversion host returned an invalid bump: ';
/** Section 12.1's refusals as amended, exact; the prefixed ones with a suffix. */
const REFUSALS = [
	'Asset conversion is not offered by this node',
	'Asset conversion host cannot bump a conversion',
	'This channel has no released asset conversion to bump',
	'Asset conversion was reverted',
	'Asset conversion records cannot be read: Invalid conversion exits',
	// N2: the held-set read's own text, the unreadable refusal alone.
	'Asset conversion records cannot be read; wallet funding is held',
	"This side does not pay the conversion's funding fee, so only the peer can bump it",
	'This side has no output of the candidate without asset units to bump it with',
	'Asset conversion candidate is not fully signed on this side yet',
	'Asset conversion cannot be bumped once its lock is on disk',
	'Asset conversion cannot be bumped once an exit is requested',
	'Asset conversion cannot be bumped once a close started',
	'Asset conversion cannot be bumped: its candidate is in a block',
	'Asset conversion cannot be bumped on a closed channel',
	'Asset conversion was cancelled on this side; it reverts once the cancel is 6 blocks deep',
	'Asset conversion is already conflicted; it reverts once the peer agrees',
	'Asset conversion requires a feerate estimate',
	'Asset conversion candidate already pays at least that feerate',
	'Asset conversion host could not sign the bump: The stub host declines',
	'Asset conversion host could not sign the bump: timed out',
	INVALID + 'its prevouts do not match its inputs',
	INVALID + 'it spends an input twice',
	INVALID + 'it spends an input of the candidate',
	INVALID + 'it spends the funding output or a peer output',
	INVALID + "it spends none of this side's candidate outputs",
	INVALID + 'it spends another reserved input',
	INVALID + "it spends an input other than this side's candidate outputs",
	INVALID + 'a witness does not verify',
	INVALID + 'it is not final',
	INVALID + 'its fee is below 4660 sats',
	INVALID + 'its weight is not standard'
] as const;

/** Texts of the cancel that are not the bump's: an engine error the bump's matcher must not map. */
const NOT_BUMP_REFUSALS = [
	'This channel has no released asset conversion to cancel',
	'Asset conversion host could not sign the cancel: The stub host declines',
	'Asset conversion host returned an invalid cancel: it is not final',
	'Asset conversion cannot be cancelled once a close started'
] as const;

/** The help lines of section 12.1, as approved. */
const HELP = [
	'  channel conversion-bump <id> [--sats-per-vbyte N]',
	"                                         Raise a released asset conversion's",
	"                                         fee with a child of this side's own",
	'                                         candidate output; fee payer only',
	'                                         (N at most 1000)'
].join('\n');

/** The README's lines of section 12.1, with v1.1's repeat sentence. */
const README_COMMAND = [
	'beignet channel conversion-bump <channelId> [--sats-per-vbyte <n>]',
	"# Raises the fee of the channel's released asset conversion: the host signs a",
	"# child that spends this side's own output of the candidate, so the candidate",
	'# and the child together pay the target rate (CPFP). Only the side that pays',
	"# the conversion's funding fee may bump. Without the flag the node's",
	'# conversion feerate estimate is used; the rate is at most 1000 sat/vB. A',
	'# repeat answers the recorded child (repeated: true) and broadcasts it again.'
].join('\n');
const README_ROW =
	"| POST | `/channel/conversion-bump` | `{ channelId, satsPerVbyte? }` | Raise the released asset conversion's fee with a child of this side's own candidate output (CPFP, fee payer only). A repeat answers the recorded child (repeated: true) and broadcasts it again. `satsPerVbyte` is at most 1000 (400 `INVALID_PARAMS` above it). A refusal is 409 `CONVERSION_BUMP_REFUSED`. |";
const OPENAPI_SUMMARY =
	"Raise the fee of the channel's released asset conversion with a child transaction (#2151 Step 6d): the host signs a spend of this side's own output of the candidate, so the candidate and the child together pay the target. Only the side that pays the conversion's funding fee may bump. A repeat answers the recorded child (repeated: true) and broadcasts it again. Without satsPerVbyte the node's conversion feerate estimate is the target.";

/** A section 5 result as the engine answers it (v1.1: no replaces). */
function engineResult(
	fields: Record<string, unknown> = {}
): Record<string, unknown> {
	return {
		bumped: true,
		repeated: false,
		channelId: CHANNEL,
		candidateTxid: '11'.repeat(32),
		childTxid: '22'.repeat(32),
		spends: ['11'.repeat(32) + ':1'],
		feeSats: 4660,
		packageFeeSats: 6460,
		packageSatsPerVbyte: 20,
		broadcastOk: true,
		...fields
	};
}

type BumpCall = (channelId: string, satsPerVbyte?: number) => Promise<unknown>;

/** BN's new method (section 9), or a throw naming it while it does not exist. */
function bumpOf(bn: BeignetNode): BumpCall {
	const fn = (bn as unknown as { bumpConversion?: BumpCall }).bumpConversion;
	if (typeof fn !== 'function')
		throw new Error('not implemented: BeignetNode.bumpConversion');
	return fn.bind(bn);
}

/** What the stubbed engine was asked. */
interface IEngineCall {
	channelId: string;
	options: Record<string, unknown> | undefined;
}

/** A BeignetNode over a stubbed engine, built with Object.create (no field initializers run). */
function nodeOver(engine: Record<string, unknown>): BeignetNode {
	return Object.assign(Object.create(BeignetNode.prototype), {
		node: engine,
		networkName: 'regtest'
	}) as unknown as BeignetNode;
}

/** A node method's throw, as code and message. */
async function thrownBy(run: () => Promise<unknown>): Promise<unknown> {
	try {
		await run();
	} catch (e) {
		expect(e, 'a BeignetError').to.be.instanceOf(BeignetError);
		return { code: (e as BeignetError).code, message: (e as Error).message };
	}
	return 'no throw';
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

describe('Conversion bump (#2151 Step 6d, L1 to L7: the route, the node and the CLI)', function () {
	// The CLI cases spawn the build; the daemon boots offline.
	this.timeout(120_000);

	const dataDir = fs.mkdtempSync(
		path.join(os.tmpdir(), 'beignet-conversion-bump-')
	);
	const home = fs.mkdtempSync(path.join(os.tmpdir(), 'beignet-cli-home-'));
	let daemon: IStartedDaemon;
	let port: number;
	const calls: IEngineCall[] = [];
	/** What the stubbed engine answers next, or throws. */
	let answer: () => Promise<unknown> = async (): Promise<unknown> =>
		engineResult();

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
		answer = async (): Promise<unknown> => engineResult();
		const e = engine();
		// Instance properties over the prototype's: a known channel, and
		// the bump answered as the case chooses.
		e.getChannel = (id: Buffer): Record<string, unknown> | undefined =>
			id.toString('hex') === CHANNEL ? { channelId: id } : undefined;
		e.bumpConversion = async (
			id: Buffer,
			options?: Record<string, unknown>
		): Promise<unknown> => {
			calls.push({
				channelId: Buffer.from(id).toString('hex'),
				options: options === undefined ? undefined : { ...options }
			});
			return answer();
		};
	});

	afterEach((): void => {
		const e = engine();
		delete e.getChannel;
		delete e.bumpConversion;
	});

	after(async (): Promise<void> => {
		await daemon?.stop();
		fs.rmSync(dataDir, { recursive: true, force: true });
		fs.rmSync(home, { recursive: true, force: true });
	});

	describe('L1. the route, its scope and its body checks (section 9)', () => {
		it('L1a. ROUTES has POST /channel/conversion-bump, admin only (scopes []) and with no idempotency key', () => {
			const found = ROUTES.filter((r): boolean => r.path === ROUTE);
			expect(
				found.map(
					(r): Record<string, unknown> => ({
						method: r.method,
						scopes: r.scopes,
						idempotent: r.idempotent
					})
				)
			).to.deep.equal([{ method: 'POST', scopes: [], idempotent: undefined }]);
			const key = 'POST ' + ROUTE;
			expect(ROUTE_SCOPES[key], 'classified admin-only').to.deep.equal([]);
			for (const scope of ['readonly', 'invoice'] as ApiScope[])
				expect(
					scopesAllowRoute(new Set<ApiScope>([scope]), key),
					scope
				).to.equal(false);
		});

		it('L1b. no channelId answers 400 INVALID_PARAMS "channelId required", and the engine is not asked', async () => {
			for (const body of [{}, { satsPerVbyte: 2 }, { channelId: '' }]) {
				const res = await request(port, ROUTE, body);
				expect(res.status, JSON.stringify(body)).to.equal(400);
				expect(errorOf(res.body), JSON.stringify(body)).to.deep.equal({
					code: 'INVALID_PARAMS',
					message: 'channelId required'
				});
			}
			expect(calls).to.deep.equal([]);
		});

		it("L1c. a malformed channelId answers 400 INVALID_PARAMS with requireChannelIdHex's text", async () => {
			for (const id of [
				'zz',
				'cd'.repeat(31),
				CHANNEL + 'e',
				'cd'.repeat(31) + 'cz'
			]) {
				const res = await request(port, ROUTE, { channelId: id });
				expect(res.status, id).to.equal(400);
				expect(errorOf(res.body), id).to.deep.equal({
					code: 'INVALID_PARAMS',
					message: 'channelId must be a 64-character hex channel id'
				});
			}
			expect(calls).to.deep.equal([]);
		});

		it('L1d. a satsPerVbyte that is not a positive number answers 400 INVALID_PARAMS "satsPerVbyte must be a positive number"; above 1000 "satsPerVbyte must be at most 1000"', async () => {
			for (const satsPerVbyte of [0, -1, '2', true, null, {}]) {
				const res = await request(port, ROUTE, {
					channelId: CHANNEL,
					satsPerVbyte
				});
				expect(res.status, JSON.stringify(satsPerVbyte)).to.equal(400);
				expect(errorOf(res.body), JSON.stringify(satsPerVbyte)).to.deep.equal({
					code: 'INVALID_PARAMS',
					message: 'satsPerVbyte must be a positive number'
				});
			}
			for (const satsPerVbyte of [1000.5, 5000]) {
				const res = await request(port, ROUTE, {
					channelId: CHANNEL,
					satsPerVbyte
				});
				expect(res.status, String(satsPerVbyte)).to.equal(400);
				expect(errorOf(res.body), String(satsPerVbyte)).to.deep.equal({
					code: 'INVALID_PARAMS',
					message: 'satsPerVbyte must be at most 1000'
				});
			}
			expect(calls).to.deep.equal([]);
		});
	});

	it('L1e. the node method refuses a rate of Infinity or NaN with INVALID_PARAMS, and 1000 reaches the engine as 250,000 sat/kw (the cap)', async () => {
		const seen: IEngineCall[] = [];
		const bn = nodeOver({
			getChannel: (): Record<string, unknown> => ({}),
			bumpConversion: async (
				id: Buffer,
				options?: Record<string, unknown>
			): Promise<unknown> => {
				seen.push({
					channelId: Buffer.from(id).toString('hex'),
					options: options === undefined ? undefined : { ...options }
				});
				return engineResult();
			}
		});
		for (const rate of [Infinity, NaN])
			expect(
				await thrownBy((): Promise<unknown> => bumpOf(bn)(CHANNEL, rate)),
				String(rate)
			).to.deep.equal({
				code: 'INVALID_PARAMS',
				message: 'satsPerVbyte must be a positive number'
			});
		expect(
			await thrownBy((): Promise<unknown> => bumpOf(bn)(CHANNEL, 1000.5)),
			'above the cap'
		).to.deep.equal({
			code: 'INVALID_PARAMS',
			message: 'satsPerVbyte must be at most 1000'
		});
		expect(seen, 'the engine is not asked').to.deep.equal([]);
		expect(await bumpOf(bn)(CHANNEL, 1000), 'the cap itself').to.deep.equal(
			engineResult()
		);
		expect(seen).to.deep.equal([
			{ channelId: CHANNEL, options: { feeratePerKw: 250000 } }
		]);
	});

	it('L2. an unknown channel answers 404 CHANNEL_NOT_FOUND "Channel not found: <id>", and the engine is not asked', async () => {
		const res = await request(port, ROUTE, { channelId: UNKNOWN });
		expect(res.status).to.equal(404);
		expect(errorOf(res.body)).to.deep.equal({
			code: 'CHANNEL_NOT_FOUND',
			message: 'Channel not found: ' + UNKNOWN
		});
		expect(calls).to.deep.equal([]);
	});

	describe('L3. the success shape (sections 5 and 9)', () => {
		it("L3a. the engine's result comes back as { ok: true, result }, and without satsPerVbyte the engine gets no feerate", async () => {
			const res = await request(port, ROUTE, { channelId: CHANNEL });
			expect(res.status).to.equal(200);
			expect(res.body).to.deep.equal({ ok: true, result: engineResult() });
			expect(calls).to.deep.equal([{ channelId: CHANNEL, options: {} }]);
		});

		it('L3b. satsPerVbyte becomes feeratePerKw = ceil(satsPerVbyte * 250)', async () => {
			const cases: [number, number][] = [
				[1, 250],
				[2.1, 525],
				[20, 5000],
				[2.0001, 501],
				[0.001, 1]
			];
			for (const [rate] of cases) {
				const res = await request(port, ROUTE, {
					channelId: CHANNEL,
					satsPerVbyte: rate
				});
				expect(res.status, String(rate)).to.equal(200);
			}
			expect(calls.map((c): unknown => c.options?.feeratePerKw)).to.deep.equal(
				cases.map(([, kw]): number => kw)
			);
		});

		it("L3c. a failed broadcast passes broadcastOk: false and its broadcastError through, the candidate's too", async () => {
			for (const broadcastError of [
				'min relay fee not met',
				'candidate: txn-mempool-conflict'
			]) {
				const result = engineResult({ broadcastOk: false, broadcastError });
				answer = async (): Promise<unknown> => result;
				const res = await request(port, ROUTE, {
					channelId: CHANNEL,
					satsPerVbyte: 3
				});
				expect(res.status).to.equal(200);
				expect(res.body).to.deep.equal({ ok: true, result });
			}
		});

		it('L3d. the node method passes the engine result through, with the id as its 32 bytes', async () => {
			const seen: IEngineCall[] = [];
			const bn = nodeOver({
				getChannel: (): Record<string, unknown> => ({}),
				bumpConversion: async (
					id: Buffer,
					options?: Record<string, unknown>
				): Promise<unknown> => {
					seen.push({
						channelId: Buffer.from(id).toString('hex'),
						options: options === undefined ? undefined : { ...options }
					});
					return engineResult();
				}
			});
			expect(await bumpOf(bn)(CHANNEL.toUpperCase(), 20)).to.deep.equal(
				engineResult()
			);
			expect(seen).to.deep.equal([
				{ channelId: CHANNEL, options: { feeratePerKw: 5000 } }
			]);
		});
	});

	it('L4. a repeat passes repeated: true through (section 4.5)', async () => {
		answer = async (): Promise<unknown> => engineResult({ repeated: true });
		const res = await request(port, ROUTE, { channelId: CHANNEL });
		expect(res.status).to.equal(200);
		expect(res.body).to.deep.equal({
			ok: true,
			result: engineResult({ repeated: true })
		});
	});

	describe('L5. each engine refusal maps to 409 CONVERSION_BUMP_REFUSED with its text (sections 9 and 12.1)', () => {
		it(`L5a. every refusal of section 12.1, exact (${REFUSALS.length} texts)`, async () => {
			expect(statusForErrorCode(REFUSED), 'the code maps to 409').to.equal(409);
			for (const text of REFUSALS) {
				answer = async (): Promise<unknown> => {
					throw new Error(text);
				};
				const res = await request(port, ROUTE, { channelId: CHANNEL });
				expect(res.status, text).to.equal(409);
				expect(errorOf(res.body), text).to.deep.include({
					code: REFUSED,
					message: text
				});
			}
		});

		it('L5b. the node method throws a BeignetError of that code with the text', async () => {
			const text =
				'Asset conversion cannot be bumped: its candidate is in a block';
			const bn = nodeOver({
				getChannel: (): Record<string, unknown> => ({}),
				bumpConversion: async (): Promise<never> => {
					throw new Error(text);
				}
			});
			expect(
				await thrownBy((): Promise<unknown> => bumpOf(bn)(CHANNEL))
			).to.deep.equal({ code: REFUSED, message: text });
		});

		it("L5c. an engine error that is not a bump refusal, a cancel's text included, is not mapped: the daemon's 500 INTERNAL_ERROR", async () => {
			for (const text of [
				'Final transport unavailable',
				...NOT_BUMP_REFUSALS
			]) {
				answer = async (): Promise<unknown> => {
					throw new Error(text);
				};
				const res = await request(port, ROUTE, { channelId: CHANNEL });
				expect(res.status, text).to.equal(500);
				expect(errorOf(res.body), text).to.deep.include({
					code: 'INTERNAL_ERROR'
				});
			}
		});
	});

	describe('L6. the CLI command (sections 9 and 12.1)', () => {
		before(assertDistCliFresh);

		it('L6a. --help prints the approved lines', async () => {
			const { stdout, code } = await runCli(home, ['--help']);
			expect(code).to.equal(0);
			expect(
				stdout.includes(HELP),
				'the help holds the approved lines, in order'
			).to.equal(true);
		});

		it('L6b. `channel conversion-bump <id> --sats-per-vbyte 2.1` posts { channelId, satsPerVbyte }, which reaches the engine as 525 sat/kw, and prints the JSON result, exit 0', async () => {
			const { stdout, code } = await runCli(home, [
				'channel',
				'conversion-bump',
				CHANNEL,
				'--sats-per-vbyte',
				'2.1'
			]);
			expect(code).to.equal(0);
			expect(JSON.parse(stdout)).to.deep.equal({
				ok: true,
				result: engineResult()
			});
			expect(calls).to.deep.equal([
				{ channelId: CHANNEL, options: { feeratePerKw: 525 } }
			]);
		});

		it('L6c. with no flag it sends no satsPerVbyte; a refusal prints the 409 envelope and exits 1', async () => {
			const text =
				"This side does not pay the conversion's funding fee, so only the peer can bump it";
			answer = async (): Promise<unknown> => {
				throw new Error(text);
			};
			const { stdout, code } = await runCli(home, [
				'channel',
				'conversion-bump',
				CHANNEL
			]);
			expect(code).to.equal(1);
			expect(JSON.parse(stdout)).to.deep.include({ ok: false });
			expect(errorOf(JSON.parse(stdout))).to.deep.include({
				code: REFUSED,
				message: text
			});
			expect(calls.map((c): unknown => c.options?.feeratePerKw)).to.deep.equal([
				undefined
			]);
		});
	});

	describe('L7. the OpenAPI entry and the README (sections 9 and 12.1)', () => {
		it('L7a. the OpenAPI operation: the summary, the body with its cap, a 200 that requires every field but broadcastError, and the 400, 404 and 409', () => {
			const spec = getOpenApiSpec() as {
				paths: Record<string, Record<string, Record<string, unknown>>>;
			};
			const op = spec.paths[ROUTE]?.post as Record<string, unknown> & {
				requestBody: {
					content: Record<string, { schema: Record<string, unknown> }>;
				};
				responses: Record<
					string,
					{
						description: string;
						content?: Record<string, { schema: Record<string, unknown> }>;
					}
				>;
			};
			expect(op, 'documented').to.not.equal(undefined);
			expect(op.summary).to.equal(OPENAPI_SUMMARY);
			expect(op.requestBody.content['application/json'].schema).to.deep.equal({
				type: 'object',
				properties: {
					channelId: { type: 'string' },
					satsPerVbyte: { type: 'number', maximum: 1000 }
				},
				required: ['channelId']
			});
			const schema = JSON.stringify(op.responses['200'].content);
			for (const field of [
				'bumped',
				'repeated',
				'channelId',
				'candidateTxid',
				'childTxid',
				'spends',
				'feeSats',
				'packageFeeSats',
				'packageSatsPerVbyte',
				'broadcastOk',
				'broadcastError'
			])
				expect(schema, field).to.include('"' + field + '"');
			expect(schema, 'v1.1: no replaces').to.not.include('replaces');
			const required = (
				JSON.parse(schema) as Record<
					string,
					{ schema: { properties?: unknown; required?: string[] } }
				>
			)['application/json'].schema;
			const inner = (required as { properties?: Record<string, unknown> })
				.properties?.result as { required?: string[] } | undefined;
			expect(
				[...(inner?.required ?? required.required ?? [])].sort()
			).to.deep.equal(
				[
					'bumped',
					'repeated',
					'channelId',
					'candidateTxid',
					'childTxid',
					'spends',
					'feeSats',
					'packageFeeSats',
					'packageSatsPerVbyte',
					'broadcastOk'
				].sort()
			);
			expect(Object.keys(op.responses).sort()).to.deep.equal([
				'200',
				'400',
				'404',
				'409'
			]);
			expect(op.responses['409'].description).to.include(REFUSED);
		});

		it("L7b. src/cli/README.md holds the command's lines after the cancel's and the route row", () => {
			const readme = fs.readFileSync(
				path.join(REPO_ROOT, 'src', 'cli', 'README.md'),
				'utf8'
			);
			const at = readme.indexOf(README_COMMAND);
			expect(at, 'the command block').to.be.above(-1);
			expect(at, "after the cancel's").to.be.above(
				readme.indexOf('beignet channel conversion-cancel')
			);
			expect(readme.includes(README_ROW), 'the route row').to.equal(true);
		});
	});
});
