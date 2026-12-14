/**
 * #2151 E1a, contract A6 C (sections A1.4, A1.6, A2.2 and A5, with the
 * recheck's R1 sentence): `channel conversion-start`, its route, its error
 * code, its OpenAPI entry and its README lines.
 *
 * A daemon starts offline, as conversion-bump.test.ts starts one, and the
 * engine's `getChannel` and `startConversion` are stubbed on
 * `daemon.node.node`, so each case reaches the node method and the handler
 * with an answer it chooses. The CLI cases spawn the built CLI against that
 * daemon.
 *
 * Unwritten code is reached through a narrow cast that fails with "not
 * implemented: <name>": `BeignetNode.startConversion`. The new error code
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
const REFERENCE = '5e'.repeat(16);
const ROUTE = '/channel/conversion-start';
const REFUSED = 'CONVERSION_START_REFUSED';
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const BAD_REFERENCE = 'reference must be 1 to 64 bytes in hex';
const HELD = 'A conversion of this channel is in progress';

/** A2.2's exact refusals: every fixed text of A2.1 that does not begin "Asset conversion requires ". */
const EXACT = [
	'Asset conversion is not offered by this node',
	'Invalid asset conversion agreement reference',
	'Asset conversion is not negotiated with this peer',
	HELD,
	'Another conversion of this channel is in progress',
	'Another conversion of this channel is pending',
	'Asset conversion host declined the terms',
	'Invalid asset conversion terms',
	'Unsupported asset conversion terms version',
	'Asset conversion terms name a different parent',
	'Asset conversion names a different target type',
	"Asset conversion channel parameters differ from the channel's",
	'Invalid asset conversion units',
	'Invalid asset conversion amounts or fees',
	"Asset conversion commitment feerate differs from the channel's",
	'Asset conversion terms name a different agreement',
	'Asset conversion agreement has expired',
	'Asset conversion lock depth must be 3 to 6',
	'Asset conversion repeats a withdrawn attempt too soon',
	'Invalid asset conversion feerate margin',
	'Asset conversion funding feerate is below the local floor',
	'Asset conversion withdrawn',
	'Peer disconnected',
	'Asset conversion ended by a close',
	"Peer's conversion of this channel goes first"
] as const;

/** A2.1's texts that begin "Asset conversion requires ", which the prefix types. */
const PREFIXED = [
	'Asset conversion requires a connected peer',
	'Asset conversion requires a channel with no HTLC',
	'Asset conversion requires a feerate estimate',
	'Asset conversion requires no asset update round in progress'
] as const;

/** Engine errors that are not a start's refusal: the daemon's 500. */
const NOT_START_REFUSALS = [
	'Final transport unavailable',
	// Begins "Asset conversion " but not "Asset conversion requires ".
	'Asset conversion attempt records cannot be read',
	'This channel has no released asset conversion to cancel'
] as const;

/** The recheck's R1 sentence, word for word. */
const RETRY =
	'The start is not cancelled when its caller goes away. A retry while it runs is refused with "A conversion of this channel is in progress" (409), and the first start goes on. A retry after the attempt ended starts a new attempt under the same reference.';

/** A1.6's help lines, wrapped at the 41-column indent. */
const HELP = [
	'  channel conversion-start <id> <reference>',
	'                                         Start converting a generation 6 channel',
	"                                         to its other type under the host's",
	'                                         agreement <reference> (1 to 64 bytes in',
	'                                         hex); returns once the terms are sent'
].join('\n');

/** A5's README command block. */
const README_COMMAND = [
	'beignet channel conversion-start <channelId> <reference>',
	"# Starts converting a generation 6 channel to its other type under the host's",
	'# agreement <reference>, 1 to 64 bytes in hex. Either side may start. It',
	'# returns once the terms are sent, with the attempt id, the terms digest and',
	'# the direction, and the conversion goes on with the peer. A refusal is 409',
	"# CONVERSION_START_REFUSED with the engine's text.",
	'# The start is not cancelled when its caller goes away. A retry while it runs',
	'# is refused with "A conversion of this channel is in progress" (409), and the',
	'# first start goes on. A retry after the attempt ended starts a new attempt',
	'# under the same reference.'
].join('\n');
const README_ROW =
	"| POST | `/channel/conversion-start` | `{ channelId, reference }` | Start converting a generation 6 channel to its other type under the host's agreement `reference` (1 to 64 bytes in hex); it answers once the terms are sent, with `attempt`, `termsDigest` and `direction`. A retry while it runs is 409 with the in-progress text. A refusal is 409 `CONVERSION_START_REFUSED` |";
const OPENAPI_SUMMARY =
	"Start converting a generation 6 channel to its other type under the host's agreement (#2151 E1): the host proposes the terms, both engines check them and both hosts confirm them. It answers once the terms are sent, with the attempt id, the terms digest and the direction, and the conversion goes on with the peer. Either side may start.";

/** An A1.2 result as the engine answers it. */
function engineResult(): Record<string, unknown> {
	return {
		started: true,
		channelId: CHANNEL,
		attempt: 'ee'.repeat(32),
		termsDigest: 'ff'.repeat(32),
		direction: 'to-asset'
	};
}

type StartCall = (channelId: string, reference: unknown) => Promise<unknown>;

/** BN's new method (A1.4), or a throw naming it while it does not exist. */
function startOf(bn: BeignetNode): StartCall {
	const fn = (bn as unknown as { startConversion?: StartCall }).startConversion;
	if (typeof fn !== 'function')
		throw new Error('not implemented: BeignetNode.startConversion');
	return fn.bind(bn);
}

/** What the stubbed engine was asked: the id and the reference, in hex. */
interface IEngineCall {
	channelId: string;
	reference: string;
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

describe('Conversion start (#2151 E1a, C: the route, the node and the CLI)', function () {
	// The CLI cases spawn the build; the daemon boots offline.
	this.timeout(120_000);

	const dataDir = fs.mkdtempSync(
		path.join(os.tmpdir(), 'beignet-conversion-start-')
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
		// the start answered as the case chooses.
		e.getChannel = (id: Buffer): Record<string, unknown> | undefined =>
			id.toString('hex') === CHANNEL ? { channelId: id } : undefined;
		e.startConversion = async (
			id: Buffer,
			req: { reference: Buffer }
		): Promise<unknown> => {
			calls.push({
				channelId: Buffer.from(id).toString('hex'),
				reference: Buffer.from(req.reference).toString('hex')
			});
			return answer();
		};
	});

	afterEach((): void => {
		const e = engine();
		delete e.getChannel;
		delete e.startConversion;
	});

	after(async (): Promise<void> => {
		await daemon?.stop();
		fs.rmSync(dataDir, { recursive: true, force: true });
		fs.rmSync(home, { recursive: true, force: true });
	});

	describe('C1. the route, its scope, its place and its body checks (A1.6)', () => {
		it('C1a. ROUTES has POST /channel/conversion-start, admin only (scopes []), with no idempotency key, before the cancel; the daemon dispatches it', async () => {
			const found = ROUTES.filter((r): boolean => r.path === ROUTE);
			expect(
				found.map(
					(r): Record<string, unknown> => ({
						method: r.method,
						scopes: r.scopes,
						idempotent: r.idempotent,
						inline: (r as { inline?: boolean }).inline
					})
				)
			).to.deep.equal([
				{ method: 'POST', scopes: [], idempotent: undefined, inline: undefined }
			]);
			const at = ROUTES.findIndex((r): boolean => r.path === ROUTE);
			expect(ROUTES[at + 1]?.path, 'beside the cancel').to.equal(
				'/channel/conversion-cancel'
			);
			const key = 'POST ' + ROUTE;
			expect(ROUTE_SCOPES[key], 'classified admin-only').to.deep.equal([]);
			for (const scope of ['readonly', 'invoice'] as ApiScope[])
				expect(
					scopesAllowRoute(new Set<ApiScope>([scope]), key),
					scope
				).to.equal(false);
			// The dispatch table has its handler: an unrouted path answers 404.
			const res = await request(port, ROUTE, {
				channelId: CHANNEL,
				reference: REFERENCE
			});
			expect(res.status, 'dispatched').to.equal(200);
		});

		it('C1b. no channelId answers 400 INVALID_PARAMS "channelId required", and the engine is not asked', async () => {
			for (const body of [
				{},
				{ reference: REFERENCE },
				{ channelId: '', reference: REFERENCE }
			]) {
				const res = await request(port, ROUTE, body);
				expect(res.status, JSON.stringify(body)).to.equal(400);
				expect(errorOf(res.body), JSON.stringify(body)).to.deep.equal({
					code: 'INVALID_PARAMS',
					message: 'channelId required'
				});
			}
			expect(calls).to.deep.equal([]);
		});

		it("C1c. a malformed channelId answers 400 INVALID_PARAMS with requireChannelIdHex's text, before the reference", async () => {
			for (const id of [
				'zz',
				'cd'.repeat(31),
				CHANNEL + 'e',
				'cd'.repeat(31) + 'cz'
			])
				for (const reference of [REFERENCE, 'z']) {
					const res = await request(port, ROUTE, { channelId: id, reference });
					expect(res.status, id).to.equal(400);
					expect(errorOf(res.body), id).to.deep.equal({
						code: 'INVALID_PARAMS',
						message: 'channelId must be a 64-character hex channel id'
					});
				}
			expect(calls).to.deep.equal([]);
		});

		it('C1d. a reference that is missing, odd in length, empty, over 128 characters, not hex or not a string answers 400 INVALID_PARAMS, and the engine is not asked', async () => {
			for (const reference of [
				undefined,
				'5',
				'5e5',
				'',
				'5e'.repeat(64) + '5e',
				'5e'.repeat(15) + 'zz',
				'0x5e',
				' 5e',
				32,
				['5e'],
				null
			]) {
				const res = await request(port, ROUTE, {
					channelId: CHANNEL,
					...(reference !== undefined && { reference })
				});
				expect(res.status, JSON.stringify(reference)).to.equal(400);
				expect(errorOf(res.body), JSON.stringify(reference)).to.deep.equal({
					code: 'INVALID_PARAMS',
					message: BAD_REFERENCE
				});
			}
			expect(calls).to.deep.equal([]);
		});
	});

	it('C2. an unknown channel answers 404 CHANNEL_NOT_FOUND "Channel not found: <id>", and the engine is not asked', async () => {
		const res = await request(port, ROUTE, {
			channelId: UNKNOWN,
			reference: REFERENCE
		});
		expect(res.status).to.equal(404);
		expect(errorOf(res.body)).to.deep.equal({
			code: 'CHANNEL_NOT_FOUND',
			message: 'Channel not found: ' + UNKNOWN
		});
		expect(calls).to.deep.equal([]);
	});

	describe('C3. the success shape (A1.2, A1.4)', () => {
		it("C3a. the engine's result comes back as { ok: true, result }, with the reference as its bytes: 1 and 64 bytes, either case", async () => {
			for (const reference of ['01', '5E'.repeat(64), 'aB'.repeat(8)]) {
				const res = await request(port, ROUTE, {
					channelId: CHANNEL,
					reference
				});
				expect(res.status, reference).to.equal(200);
				expect(res.body).to.deep.equal({ ok: true, result: engineResult() });
			}
			expect(calls).to.deep.equal([
				{ channelId: CHANNEL, reference: '01' },
				{ channelId: CHANNEL, reference: '5e'.repeat(64) },
				{ channelId: CHANNEL, reference: 'ab'.repeat(8) }
			]);
		});

		it('C3b. the node method passes the engine result through, with the id as its 32 bytes', async () => {
			const seen: IEngineCall[] = [];
			const bn = nodeOver({
				getChannel: (): Record<string, unknown> => ({}),
				startConversion: async (
					id: Buffer,
					req: { reference: Buffer }
				): Promise<unknown> => {
					seen.push({
						channelId: Buffer.from(id).toString('hex'),
						reference: Buffer.from(req.reference).toString('hex')
					});
					return engineResult();
				}
			});
			expect(await startOf(bn)(CHANNEL.toUpperCase(), REFERENCE)).to.deep.equal(
				engineResult()
			);
			expect(seen).to.deep.equal([
				{ channelId: CHANNEL, reference: REFERENCE }
			]);
		});

		it('C3c. the node method checks the id, then the reference, then the channel, before the engine', async () => {
			const seen: string[] = [];
			const bn = nodeOver({
				getChannel: (): undefined => {
					seen.push('getChannel');
					return undefined;
				},
				startConversion: async (): Promise<unknown> => {
					seen.push('startConversion');
					return engineResult();
				}
			});
			expect(await thrownBy(() => startOf(bn)('zz', 'z'))).to.deep.equal({
				code: 'INVALID_PARAMS',
				message: 'channelId must be a 64-character hex channel id'
			});
			expect(await thrownBy(() => startOf(bn)(CHANNEL, 'z'))).to.deep.equal({
				code: 'INVALID_PARAMS',
				message: BAD_REFERENCE
			});
			expect(seen, 'nothing asked yet').to.deep.equal([]);
			expect(
				await thrownBy(() => startOf(bn)(CHANNEL, REFERENCE))
			).to.deep.equal({
				code: 'CHANNEL_NOT_FOUND',
				message: 'Channel not found: ' + CHANNEL
			});
			expect(seen).to.deep.equal(['getChannel']);
		});
	});

	describe('C4. engine refusals map to 409 CONVERSION_START_REFUSED with their text (A2.2)', () => {
		it(`C4a. every exact refusal (${EXACT.length} texts) and every prefixed one`, async () => {
			expect(statusForErrorCode(REFUSED), 'the code maps to 409').to.equal(409);
			for (const text of [...EXACT, ...PREFIXED]) {
				answer = async (): Promise<unknown> => {
					throw new Error(text);
				};
				const res = await request(port, ROUTE, {
					channelId: CHANNEL,
					reference: REFERENCE
				});
				expect(res.status, text).to.equal(409);
				expect(errorOf(res.body), text).to.deep.include({
					code: REFUSED,
					message: text
				});
			}
		});

		it('C4b. the node method throws a BeignetError of that code with the text', async () => {
			const text = 'Asset conversion requires a channel with no HTLC';
			const bn = nodeOver({
				getChannel: (): Record<string, unknown> => ({}),
				startConversion: async (): Promise<never> => {
					throw new Error(text);
				}
			});
			expect(
				await thrownBy(() => startOf(bn)(CHANNEL, REFERENCE))
			).to.deep.equal({ code: REFUSED, message: text });
		});

		it('C4c. an engine error that is not a start refusal, one that begins "Asset conversion " included, is not mapped: the daemon\'s 500 INTERNAL_ERROR', async () => {
			for (const text of NOT_START_REFUSALS) {
				answer = async (): Promise<unknown> => {
					throw new Error(text);
				};
				const res = await request(port, ROUTE, {
					channelId: CHANNEL,
					reference: REFERENCE
				});
				expect(res.status, text).to.equal(500);
				expect(errorOf(res.body), text).to.deep.include({
					code: 'INTERNAL_ERROR'
				});
			}
		});
	});

	it('C5. a retry while the first start is at its host is 409 with the in-progress text, and the first then answers 200 (S7)', async () => {
		let open!: () => void;
		const gate = new Promise<void>((done) => (open = done));
		let running = false;
		// The engine's own rule (A2.3): a live attempt refuses another start.
		answer = async (): Promise<unknown> => {
			if (running) throw new Error(HELD);
			running = true;
			await gate;
			running = false;
			return engineResult();
		};
		const first = request(port, ROUTE, {
			channelId: CHANNEL,
			reference: REFERENCE
		});
		for (let n = 0; n < 50 && calls.length === 0; n++)
			await new Promise((done) => setTimeout(done, 10));
		expect(calls, 'the first is at the engine').to.have.length(1);
		const retry = await request(port, ROUTE, {
			channelId: CHANNEL,
			reference: REFERENCE
		});
		expect(retry.status).to.equal(409);
		expect(errorOf(retry.body)).to.deep.include({
			code: REFUSED,
			message: HELD
		});
		open();
		const res = await first;
		expect(res.status).to.equal(200);
		expect(res.body).to.deep.equal({ ok: true, result: engineResult() });
	});

	describe('C6. the CLI command (A1.6)', () => {
		before(assertDistCliFresh);

		it('C6a. --help prints the approved lines', async () => {
			const { stdout, code } = await runCli(home, ['--help']);
			expect(code).to.equal(0);
			expect(
				stdout.includes(HELP),
				'the help holds the approved lines, in order'
			).to.equal(true);
		});

		it('C6b. `channel conversion-start <id> <reference>` posts { channelId, reference } and prints the JSON result, exit 0', async () => {
			const { stdout, code } = await runCli(home, [
				'channel',
				'conversion-start',
				CHANNEL,
				REFERENCE
			]);
			expect(code).to.equal(0);
			expect(JSON.parse(stdout)).to.deep.equal({
				ok: true,
				result: engineResult()
			});
			expect(calls).to.deep.equal([
				{ channelId: CHANNEL, reference: REFERENCE }
			]);
		});

		it('C6c. a refusal prints the 409 envelope and exits 1', async () => {
			const text = 'Asset conversion is not negotiated with this peer';
			answer = async (): Promise<unknown> => {
				throw new Error(text);
			};
			const { stdout, code } = await runCli(home, [
				'channel',
				'conversion-start',
				CHANNEL,
				REFERENCE
			]);
			expect(code).to.equal(1);
			expect(JSON.parse(stdout)).to.deep.include({ ok: false });
			expect(errorOf(JSON.parse(stdout))).to.deep.include({
				code: REFUSED,
				message: text
			});
		});
	});

	describe('C7. the OpenAPI entry and the README (A1.6, A5, R1)', () => {
		it('C7a. the OpenAPI operation: the summary, the description with the retry sentence, the body, a 200 that requires all five fields, and the 400, 404 and 409', () => {
			const spec = getOpenApiSpec() as {
				paths: Record<string, Record<string, Record<string, unknown>>>;
			};
			const op = spec.paths[ROUTE]?.post as Record<string, unknown> & {
				description: string;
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
			expect(op.description, 'the retry sentence').to.include(RETRY);
			const body = op.requestBody.content['application/json'].schema as {
				properties: Record<string, Record<string, unknown>>;
				required: string[];
			};
			expect(Object.keys(body.properties)).to.deep.equal([
				'channelId',
				'reference'
			]);
			expect(body.required).to.deep.equal(['channelId', 'reference']);
			expect(body.properties.reference.pattern).to.equal(
				'^([0-9a-fA-F]{2}){1,64}$'
			);
			const schema = JSON.parse(
				JSON.stringify(op.responses['200'].content)
			) as Record<
				string,
				{
					schema: {
						required?: string[];
						properties?: Record<string, { required?: string[] }>;
					};
				}
			>;
			const outer = schema['application/json'].schema;
			const inner = outer.properties?.result ?? outer;
			expect([...(inner.required ?? [])].sort()).to.deep.equal(
				['started', 'channelId', 'attempt', 'termsDigest', 'direction'].sort()
			);
			expect(Object.keys(op.responses).sort()).to.deep.equal([
				'200',
				'400',
				'404',
				'409'
			]);
			expect(op.responses['409'].description).to.include(REFUSED);
		});

		it("C7b. src/cli/README.md holds the command's lines after the cancel's, with the retry sentence, and the route row before the cancel's", () => {
			const readme = fs.readFileSync(
				path.join(REPO_ROOT, 'src', 'cli', 'README.md'),
				'utf8'
			);
			const at = readme.indexOf(README_COMMAND);
			expect(at, 'the command block').to.be.above(-1);
			expect(at, "after the cancel's").to.be.above(
				readme.indexOf('beignet channel conversion-cancel')
			);
			expect(at, "before the bump's").to.be.below(
				readme.indexOf('beignet channel conversion-bump')
			);
			const prose = README_COMMAND.split('\n')
				.slice(1)
				.map((line): string => line.replace(/^# /, ''))
				.join(' ');
			expect(prose, 'the retry sentence, word for word').to.include(RETRY);
			const row = readme.indexOf(README_ROW);
			expect(row, 'the route row').to.be.above(-1);
			expect(row, "before the cancel's row").to.be.below(
				readme.indexOf('| POST | `/channel/conversion-cancel` |')
			);
		});
	});
});
