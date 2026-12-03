/**
 * #2151 Step 6c1, contract section 13 L1 to L7 (sections 9 and 10 as
 * amended by v1.1 items 23 and 24): `channel conversion-cancel`, its route
 * and its error code.
 *
 * A daemon starts offline, as channel-id-validation.test.ts starts one,
 * and the engine's `getChannel` and `cancelConversion` are stubbed on
 * `daemon.node.node`, so each case reaches the node method and the
 * handler with an answer it chooses. The CLI cases spawn the built CLI
 * against that daemon, as splice-out-cli-flags.test.ts does.
 *
 * Unwritten code is reached through narrow casts that fail with "not
 * implemented: <name>": `BeignetNode.cancelConversion`. The new error code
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
import { ROUTES } from '../../src/cli/routes';
import { assertDistCliFresh, DIST_CLI } from './helpers/dist-cli';

const MNEMONIC =
	'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';

const CHANNEL = 'cd'.repeat(32);
const UNKNOWN = 'ab'.repeat(32);
const ROUTE = '/channel/conversion-cancel';
const REFUSED = 'CONVERSION_CANCEL_REFUSED';
const REPO_ROOT = path.resolve(__dirname, '..', '..');

/** Section 9's refusals, exact; the two prefixed ones with a suffix. */
const REFUSALS = [
	'Asset conversion is not offered by this node',
	'This channel has no released asset conversion to cancel',
	'Asset conversion was reverted',
	'Asset conversion records cannot be read: Invalid conversion exits',
	// The reservation read's own text, the unreadable refusal alone (v1.2
	// item 4, the diff review's MUST-2).
	'Asset conversion records cannot be read; wallet funding is held',
	'This side added no input to the conversion, so only the peer can cancel it',
	'Asset conversion cannot be cancelled once its lock is on disk',
	'Asset conversion cannot be cancelled once an exit is requested',
	'Asset conversion cannot be cancelled once a close started',
	'Asset conversion cannot be cancelled: its candidate is in a block',
	'Asset conversion cannot be cancelled on a closed channel',
	'Asset conversion is already conflicted; it reverts once the peer agrees',
	'Asset conversion cannot be cancelled without a chain backend',
	'Asset conversion requires a feerate estimate',
	'Asset conversion host could not sign the cancel: The stub host declines',
	'Asset conversion host could not sign the cancel: its prevouts could not be fetched: connect ECONNRESET',
	'Asset conversion host returned an invalid cancel: its prevouts do not match its inputs',
	"Asset conversion host returned an invalid cancel: it spends none of this side's reserved inputs",
	'Asset conversion host returned an invalid cancel: it spends the shared input or a peer input',
	'Asset conversion host returned an invalid cancel: it spends another reserved input',
	'Asset conversion host returned an invalid cancel: it spends an input twice or an output of the candidate',
	'Asset conversion host returned an invalid cancel: a witness does not verify',
	'Asset conversion host returned an invalid cancel: it is not final',
	'Asset conversion host returned an invalid cancel: its fee is below 1911 sats',
	"Asset conversion host returned an invalid cancel: its feerate is not above the candidate's",
	'Asset conversion host returned an invalid cancel: its weight is not standard'
] as const;

/** The help lines of survey section 3, as approved. */
const HELP = [
	'  channel conversion-cancel <id> [--sats-per-vbyte N]',
	'                                         Cancel a released asset conversion by',
	"                                         double-spending this side's own input;",
	"                                         both sides go back to the channel's",
	'                                         old type once that is 6 blocks deep'
].join('\n');

/** A section 4 result as the engine answers it. */
function engineResult(
	fields: Record<string, unknown> = {}
): Record<string, unknown> {
	return {
		cancelled: true,
		repeated: false,
		channelId: CHANNEL,
		candidateTxid: '11'.repeat(32),
		cancelTxid: '22'.repeat(32),
		spends: ['33'.repeat(32) + ':1'],
		feeSats: 1911,
		satsPerVbyte: 17.2,
		broadcastOk: true,
		revertsAtDepth: 6,
		...fields
	};
}

type CancelCall = (
	channelId: string,
	satsPerVbyte?: number
) => Promise<unknown>;

/** BN's new method (section 10), or a throw naming it while it does not exist. */
function cancelOf(bn: BeignetNode): CancelCall {
	const fn = (bn as unknown as { cancelConversion?: CancelCall })
		.cancelConversion;
	if (typeof fn !== 'function')
		throw new Error('not implemented: BeignetNode.cancelConversion');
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

describe('Conversion cancel (#2151 Step 6c1, L1 to L7: the route, the node and the CLI)', function () {
	// The CLI cases spawn the build; the daemon boots offline.
	this.timeout(120_000);

	const dataDir = fs.mkdtempSync(
		path.join(os.tmpdir(), 'beignet-conversion-cancel-')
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
		// the cancel answered as the case chooses.
		e.getChannel = (id: Buffer): Record<string, unknown> | undefined =>
			id.toString('hex') === CHANNEL ? { channelId: id } : undefined;
		e.cancelConversion = async (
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
		delete e.cancelConversion;
	});

	after(async (): Promise<void> => {
		await daemon?.stop();
		fs.rmSync(dataDir, { recursive: true, force: true });
		fs.rmSync(home, { recursive: true, force: true });
	});

	describe('L1. the route, its scope and its body checks (section 10, v1.1 item 24)', () => {
		it('L1a. ROUTES has POST /channel/conversion-cancel, admin only (scopes []) and with no idempotency key', () => {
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

		it('L1d. a satsPerVbyte that is not a positive number answers 400 INVALID_PARAMS "satsPerVbyte must be a positive number"', async () => {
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
			expect(calls).to.deep.equal([]);
		});
	});

	it("L1e. the node method refuses a rate of Infinity or NaN, which JSON cannot carry to the route, with INVALID_PARAMS, and the engine is not asked (the 6c1 code worker's pin of mutant l1-rate-finite)", async () => {
		const seen: unknown[] = [];
		const bn = nodeOver({
			getChannel: (): Record<string, unknown> => ({}),
			cancelConversion: async (): Promise<unknown> => {
				seen.push(1);
				return engineResult();
			}
		});
		for (const rate of [Infinity, NaN]) {
			let thrown: unknown;
			try {
				await cancelOf(bn)(CHANNEL, rate);
			} catch (e) {
				thrown = e;
			}
			expect(thrown, String(rate) + ': a BeignetError').to.be.instanceOf(
				BeignetError
			);
			expect(
				{
					code: (thrown as BeignetError).code,
					message: (thrown as Error).message
				},
				String(rate)
			).to.deep.equal({
				code: 'INVALID_PARAMS',
				message: 'satsPerVbyte must be a positive number'
			});
		}
		expect(seen, 'the engine is not asked').to.deep.equal([]);
	});

	it("L1f. the node method refuses a rate above 1000 sat/vB (1000.5 and 5000) with INVALID_PARAMS and asks nothing of the engine; 1000 reaches it as 250,000 sat/kw (the owner's cap)", async () => {
		const seen: IEngineCall[] = [];
		const bn = nodeOver({
			getChannel: (): Record<string, unknown> => ({}),
			cancelConversion: async (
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
		for (const rate of [1000.5, 5000]) {
			let thrown: unknown;
			try {
				await cancelOf(bn)(CHANNEL, rate);
			} catch (e) {
				thrown = e;
			}
			expect(thrown, String(rate) + ': a BeignetError').to.be.instanceOf(
				BeignetError
			);
			expect(
				{
					code: (thrown as BeignetError).code,
					message: (thrown as Error).message
				},
				String(rate)
			).to.deep.equal({
				code: 'INVALID_PARAMS',
				message: 'satsPerVbyte must be at most 1000'
			});
		}
		expect(seen, 'the engine is not asked').to.deep.equal([]);
		expect(await cancelOf(bn)(CHANNEL, 1000), 'the cap itself').to.deep.equal(
			engineResult()
		);
		expect(seen).to.deep.equal([
			{ channelId: CHANNEL, options: { feeratePerKw: 250000 } }
		]);
	});

	it('L2. an unknown channel answers 404 CHANNEL_NOT_FOUND "Channel not found: <id>", and the engine is not asked (section 10, v1.1 item 22: C2 is here)', async () => {
		const res = await request(port, ROUTE, { channelId: UNKNOWN });
		expect(res.status).to.equal(404);
		expect(errorOf(res.body)).to.deep.equal({
			code: 'CHANNEL_NOT_FOUND',
			message: 'Channel not found: ' + UNKNOWN
		});
		expect(calls).to.deep.equal([]);
	});

	describe('L3. the success shape (sections 4 and 10, v1.1 item 24)', () => {
		it("L3a. the engine's result comes back as { ok: true, result }, and without satsPerVbyte the engine gets no feerate", async () => {
			const res = await request(port, ROUTE, { channelId: CHANNEL });
			expect(res.status).to.equal(200);
			expect(res.body).to.deep.equal({ ok: true, result: engineResult() });
			expect(calls.map((c): string => c.channelId)).to.deep.equal([CHANNEL]);
			expect(
				calls[0].options?.feeratePerKw,
				'only a missing option falls back to the estimate'
			).to.equal(undefined);
		});

		it('L3b. satsPerVbyte becomes feeratePerKw = ceil(satsPerVbyte * 250)', async () => {
			const cases: [number, number][] = [
				[1, 250],
				[17.2, 4300],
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

		it('L3c. a failed broadcast passes broadcastOk: false and its broadcastError through', async () => {
			const result = engineResult({
				broadcastOk: false,
				broadcastError: 'insufficient fee, rejecting replacement'
			});
			answer = async (): Promise<unknown> => result;
			const res = await request(port, ROUTE, {
				channelId: CHANNEL,
				satsPerVbyte: 3
			});
			expect(res.status).to.equal(200);
			expect(res.body).to.deep.equal({ ok: true, result });
		});

		it('L3d. the node method passes the engine result through, with the id as its 32 bytes', async () => {
			const seen: IEngineCall[] = [];
			const bn = nodeOver({
				getChannel: (): Record<string, unknown> => ({}),
				cancelConversion: async (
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
			expect(await cancelOf(bn)(CHANNEL.toUpperCase(), 17.2)).to.deep.equal(
				engineResult()
			);
			expect(seen).to.deep.equal([
				{ channelId: CHANNEL, options: { feeratePerKw: 4300 } }
			]);
		});
	});

	it('L4. a repeat passes repeated: true through (section 4)', async () => {
		answer = async (): Promise<unknown> => engineResult({ repeated: true });
		const res = await request(port, ROUTE, { channelId: CHANNEL });
		expect(res.status).to.equal(200);
		expect(res.body).to.deep.equal({
			ok: true,
			result: engineResult({ repeated: true })
		});
	});

	describe('L5. each engine refusal maps to 409 CONVERSION_CANCEL_REFUSED with its text (sections 9 and 10, v1.1 items 11, 20 and 21, v1.2 item 4)', () => {
		it(`L5a. every refusal of section 9, exact (${REFUSALS.length} texts)`, async () => {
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
				'Asset conversion cannot be cancelled: its candidate is in a block';
			const bn = nodeOver({
				getChannel: (): Record<string, unknown> => ({}),
				cancelConversion: async (): Promise<never> => {
					throw new Error(text);
				}
			});
			let thrown: unknown;
			try {
				await cancelOf(bn)(CHANNEL);
			} catch (e) {
				thrown = e;
			}
			expect(thrown, 'a BeignetError').to.be.instanceOf(BeignetError);
			expect({
				code: (thrown as BeignetError).code,
				message: (thrown as Error).message
			}).to.deep.equal({ code: REFUSED, message: text });
		});

		it("L5c. an engine error that is not a cancel refusal is not mapped: the daemon's 500 INTERNAL_ERROR", async () => {
			answer = async (): Promise<unknown> => {
				throw new Error('Final transport unavailable');
			};
			const res = await request(port, ROUTE, { channelId: CHANNEL });
			expect(res.status).to.equal(500);
			expect(errorOf(res.body)).to.deep.include({ code: 'INTERNAL_ERROR' });
		});
	});

	describe('L6. the CLI command (section 10, survey section 3)', () => {
		before(assertDistCliFresh);

		it('L6a. --help prints the approved lines', async () => {
			const { stdout, code } = await runCli(home, ['--help']);
			expect(code).to.equal(0);
			expect(
				stdout.includes(HELP),
				'the help holds the approved lines, in order'
			).to.equal(true);
		});

		it('L6b. `channel conversion-cancel <id> --sats-per-vbyte N` posts { channelId, satsPerVbyte } and prints the JSON result, exit 0', async () => {
			const { stdout, code } = await runCli(home, [
				'channel',
				'conversion-cancel',
				CHANNEL,
				'--sats-per-vbyte',
				'17.2'
			]);
			expect(code).to.equal(0);
			expect(JSON.parse(stdout)).to.deep.equal({
				ok: true,
				result: engineResult()
			});
			expect(calls).to.deep.equal([
				{ channelId: CHANNEL, options: { feeratePerKw: 4300 } }
			]);
		});

		it('L6d. `--sats-per-vbyte 5000` answers INVALID_PARAMS "satsPerVbyte must be at most 1000", exit 1, and the engine is not asked (the owner\'s cap)', async () => {
			const { stdout, code } = await runCli(home, [
				'channel',
				'conversion-cancel',
				CHANNEL,
				'--sats-per-vbyte',
				'5000'
			]);
			expect(code).to.equal(1);
			expect(JSON.parse(stdout)).to.deep.include({ ok: false });
			expect(errorOf(JSON.parse(stdout))).to.deep.include({
				code: 'INVALID_PARAMS',
				message: 'satsPerVbyte must be at most 1000'
			});
			expect(calls).to.deep.equal([]);
		});

		it('L6c. with no flag it sends no satsPerVbyte; a refusal prints the 409 envelope and exits 1', async () => {
			const text = 'Asset conversion was reverted';
			answer = async (): Promise<unknown> => {
				throw new Error(text);
			};
			const { stdout, code } = await runCli(home, [
				'channel',
				'conversion-cancel',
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
});
