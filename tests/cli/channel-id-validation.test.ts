/**
 * Issue #1603: eight channel methods decoded the caller's channel id with
 * Buffer.from(id, 'hex'), which stops at the first non-hex pair. A typo, a
 * short id or a trailing character decoded to some other byte string, so a
 * lookup could answer about another channel and a policy or fee update could
 * land on one, all with a 200. Each now refuses anything but 64 hex characters
 * as INVALID_PARAMS, the way the close and splice paths already did (#463,
 * #469).
 */

import { expect } from 'chai';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { AddressInfo } from 'net';
import { BeignetError, BeignetErrorCode } from '../../src/cli/errors';
import { BeignetNode } from '../../src/cli/beignet-node';
import {
	IStartedDaemon,
	startDaemon,
	statusForErrorCode
} from '../../src/cli/daemon';

const MNEMONIC =
	'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';

const CHANNEL_ID = 'cd'.repeat(32);

/** Each decodes, unchecked, to a buffer that is not the id the caller meant. */
const MALFORMED_IDS: Array<[string, string]> = [
	['non-hex', 'zz'],
	['62 characters', 'cd'.repeat(31)],
	['a trailing character', CHANNEL_ID + 'e'],
	['a typo in the last pair', 'cd'.repeat(31) + 'cz']
];

const ENGINE_METHODS = [
	'rebroadcastClose',
	'getChannel',
	'getChannelHealth',
	'getChannelManager',
	'updateChannelFee',
	'setChannelPolicy',
	'getChannelPolicy',
	'waitForChannelReady',
	'listChannels',
	'rebalanceChannel',
	// #2151 Step 6c1 (v1.1 item 23).
	'cancelConversion',
	// #2151 Step 6d (section 9).
	'bumpConversion',
	// #2241.
	'replaceConversion',
	// #2151 E1a (A6).
	'startConversion'
];

/** A BeignetNode whose engine fails the test if the id guard is skipped. */
function guardedNode(): BeignetNode {
	const engine: Record<string, unknown> = {};
	for (const name of ENGINE_METHODS) {
		engine[name] = (): never =>
			expect.fail(`${name}: the id guard was skipped`);
	}
	return Object.assign(Object.create(BeignetNode.prototype), {
		node: engine,
		networkName: 'regtest'
	}) as unknown as BeignetNode;
}

/**
 * #2151 Step 6d (section 9): BeignetNode.bumpConversion, reached through a
 * narrow cast that names it while it does not exist.
 */
function bumpConversionOf(bn: BeignetNode): (id: string) => unknown {
	const fn = (bn as unknown as { bumpConversion?: (id: string) => unknown })
		.bumpConversion;
	if (typeof fn !== 'function')
		throw new Error('not implemented: BeignetNode.bumpConversion');
	return fn.bind(bn);
}

/**
 * #2151 E1a (A1.4): BeignetNode.startConversion, reached through a narrow
 * cast that names it while it does not exist.
 */
function startConversionOf(
	bn: BeignetNode
): (id: string, reference: string) => unknown {
	const fn = (
		bn as unknown as {
			startConversion?: (id: string, reference: string) => unknown;
		}
	).startConversion;
	if (typeof fn !== 'function')
		throw new Error('not implemented: BeignetNode.startConversion');
	return fn.bind(bn);
}

/**
 * #2151 Step 6c1 (v1.1 item 23): BeignetNode.cancelConversion, reached
 * through a narrow cast that names it while it does not exist.
 */
function cancelConversionOf(bn: BeignetNode): (id: string) => unknown {
	const fn = (bn as unknown as { cancelConversion?: (id: string) => unknown })
		.cancelConversion;
	if (typeof fn !== 'function')
		throw new Error('not implemented: BeignetNode.cancelConversion');
	return fn.bind(bn);
}

const METHODS: Array<[string, (bn: BeignetNode, id: string) => unknown]> = [
	['rebroadcastClose', (bn, id): unknown => bn.rebroadcastClose(id)],
	['getChannel', (bn, id): unknown => bn.getChannel(id)],
	['getChannelHealth', (bn, id): unknown => bn.getChannelHealth(id)],
	['getChannelDiagnostics', (bn, id): unknown => bn.getChannelDiagnostics(id)],
	['updateChannelFee', (bn, id): unknown => bn.updateChannelFee(id, 253)],
	[
		'updateChannelPolicy',
		(bn, id): unknown => bn.updateChannelPolicy(id, { feeBaseMsat: 1 })
	],
	['getChannelPolicy', (bn, id): unknown => bn.getChannelPolicy(id)],
	['waitForChannelReady', (bn, id): unknown => bn.waitForChannelReady(id, 10)],
	// Issue #1653: these checked inline with their own wording.
	['fforEpoch', (bn, id): unknown => bn.fforEpoch(id)],
	['forceCloseChannel', (bn, id): unknown => bn.forceCloseChannel(id)],
	[
		'rebalanceChannel (from)',
		(bn, id): unknown => bn.rebalanceChannel(id, CHANNEL_ID, 1000, 10)
	],
	[
		'rebalanceChannel (to)',
		(bn, id): unknown => bn.rebalanceChannel(CHANNEL_ID, id, 1000, 10)
	],
	['cancelConversion', (bn, id): unknown => cancelConversionOf(bn)(id)],
	['bumpConversion', (bn, id): unknown => bumpConversionOf(bn)(id)],
	['replaceConversion', (bn, id): unknown => bn.replaceConversion(id)],
	[
		'startConversion',
		(bn, id): unknown => startConversionOf(bn)(id, '5e'.repeat(16))
	]
];

describe('Issue #1603: channel methods refuse a malformed channel id', () => {
	for (const [method, call] of METHODS) {
		for (const [label, id] of MALFORMED_IDS) {
			it(`${method} refuses ${label}`, async () => {
				try {
					await call(guardedNode(), id);
				} catch (err: unknown) {
					expect(err).to.be.instanceOf(BeignetError);
					const code = (err as BeignetError).code;
					expect(code).to.equal(BeignetErrorCode.INVALID_PARAMS);
					expect(statusForErrorCode(code)).to.equal(400);
					expect((err as Error).message).to.match(
						/^\w+ must be a 64-character hex channel id$/
					);
					return;
				}
				expect.fail(`${method}: expected a refusal`);
			});
		}
	}

	it('passes a well-formed id through as its 32 bytes, any case', () => {
		const seen: Buffer[] = [];
		const bn = Object.assign(Object.create(BeignetNode.prototype), {
			node: {
				getChannel: (id: Buffer): null => {
					seen.push(id);
					return null;
				}
			}
		}) as unknown as BeignetNode;
		expect(bn.getChannel(CHANNEL_ID)).to.equal(null);
		expect(bn.getChannel(CHANNEL_ID.toUpperCase())).to.equal(null);
		expect(seen.map((id) => id.toString('hex'))).to.deep.equal([
			CHANNEL_ID,
			CHANNEL_ID
		]);
	});

	// Issue #1654: 'all' was a sentinel here, so a body channelId of "all"
	// rewrote every channel's policy without all:true.
	it("refuses 'all' as a channel id", () => {
		expect(() =>
			guardedNode().updateChannelPolicy('all', { feeBaseMsat: 1 })
		).to.throw(BeignetError, 'channelId must be a 64-character hex channel id');
	});

	it('updateAllChannelPolicies updates every channel', () => {
		const ids = ['aa'.repeat(32), 'bb'.repeat(32)];
		let target: unknown;
		const bn = Object.assign(Object.create(BeignetNode.prototype), {
			node: {
				listChannels: (): Array<{ channelId: Buffer }> =>
					ids.map((id) => ({ channelId: Buffer.from(id, 'hex') })),
				setChannelPolicy: (id: unknown): void => {
					target = id;
				},
				getChannelPolicy: (): Record<string, unknown> => ({
					feeBaseMsat: 1,
					feeProportionalMillionths: 0,
					cltvExpiryDelta: 40,
					htlcMinimumMsat: 1000n,
					htlcMaximumMsat: 2000n,
					source: 'override'
				})
			}
		}) as unknown as BeignetNode;
		const result = bn.updateAllChannelPolicies({ feeBaseMsat: 1 });
		expect(target).to.equal('all');
		expect(result.updated).to.equal(2);
		expect(result.policies.map((p) => p.channelId)).to.deep.equal(ids);
	});
});

/**
 * Every `Buffer.from(` in the source whose first argument names a channel id,
 * as `line: argument`. requireChannelIdHex decodes its parameter `value`, so
 * the helper itself never matches. A short channel id is a different thing.
 */
function rawChannelIdDecodes(source: string): string[] {
	const hits: string[] = [];
	const decode = /Buffer\.from\(\s*((?:[\w$]+[!?]?\.)*([\w$]+))(?![\w$.([])/g;
	for (const m of source.matchAll(decode)) {
		if (!/channelid/i.test(m[2]) || /^shortchannelid/i.test(m[2])) continue;
		const line = source.slice(0, m.index).split('\n').length;
		hits.push(`${line}: ${m[1]}`);
	}
	return hits;
}

describe('Issue #1653: beignet-node.ts decodes channel ids only through requireChannelIdHex', () => {
	it('has no raw Buffer.from of a channel id', () => {
		const source = fs.readFileSync(
			path.join(__dirname, '../../src/cli/beignet-node.ts'),
			'utf8'
		);
		expect(rawChannelIdDecodes(source)).to.deep.equal([]);
	});

	it('catches an inline decode reintroduced', () => {
		const planted = [
			"const a = Buffer.from(channelId, 'hex');",
			'const b = Buffer.from(',
			'\tbody.toChannelId,',
			"\t'hex'",
			');',
			"const c = Buffer.from(params?.channelIdHex as string, 'hex');",
			"const d = Buffer.from(h.shortChannelId, 'hex');",
			"const e = Buffer.from(value, 'hex');"
		].join('\n');
		expect(rawChannelIdDecodes(planted)).to.deep.equal([
			'1: channelId',
			'2: body.toChannelId',
			'6: params?.channelIdHex'
		]);
	});
});

function request(
	port: number,
	method: 'GET' | 'POST',
	route: string,
	body?: Record<string, unknown>
): Promise<{ status: number; body: Record<string, unknown> }> {
	return new Promise((resolve, reject) => {
		const payload = body === undefined ? '' : JSON.stringify(body);
		const req = http.request(
			{
				hostname: '127.0.0.1',
				port,
				path: route,
				method,
				headers: {
					'Content-Type': 'application/json',
					'Content-Length': Buffer.byteLength(payload)
				}
			},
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
		req.end(payload);
	});
}

describe('Issue #1603: channel routes answer a malformed id with 400', function () {
	this.timeout(30_000);

	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'beignet-channel-id-'));
	let daemon: IStartedDaemon;
	let port: number;

	before(async () => {
		// Offline (unreachable Electrum): every case is refused before anything
		// needs a chain source.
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
			dataDir: dir
		});
		port = (daemon.server.address() as AddressInfo).port;
	});

	after(async () => {
		await daemon.stop();
		fs.rmSync(dir, { recursive: true, force: true });
	});

	/** Each route, and for a POST the rest of a body it would otherwise accept. */
	const ROUTES: Array<[string, Record<string, unknown>?]> = [
		['POST /channel/rebroadcast-close', {}],
		['GET /channel'],
		['GET /channel/health'],
		['GET /channel/diagnostics'],
		['POST /channel/update-fee', { feeratePerKw: 253 }],
		['POST /channel/update-commitment-feerate', { feeratePerKw: 253 }],
		['POST /channel/update-policy', { feeBaseMsat: 1 }],
		['GET /channel/policy'],
		['POST /channel/wait-ready', { timeoutMs: 10 }],
		// #2151 Step 6c1 (v1.1 item 23).
		['POST /channel/conversion-cancel', {}],
		// #2151 Step 6d (section 9).
		['POST /channel/conversion-bump', {}],
		// #2241.
		['POST /channel/conversion-replace', {}],
		// #2151 E1a (A6).
		['POST /channel/conversion-start', { reference: '5e'.repeat(16) }]
	];

	for (const [route, rest] of ROUTES) {
		it(`${route} refuses every malformed id as INVALID_PARAMS`, async () => {
			const routePath = route.split(' ')[1];
			for (const [label, id] of MALFORMED_IDS) {
				const res =
					rest === undefined
						? await request(
								port,
								'GET',
								`${routePath}?channelId=${encodeURIComponent(id)}`
						  )
						: await request(port, 'POST', routePath, {
								channelId: id,
								...rest
						  });
				expect(res.status, label).to.equal(400);
				expect(res.body.ok, label).to.equal(false);
				expect((res.body.error as { code: string }).code, label).to.equal(
					'INVALID_PARAMS'
				);
			}
		});
	}

	it('POST /channel/update-policy takes all:true, not a channelId of "all"', async () => {
		const engine = (daemon.node as unknown as { node: Record<string, unknown> })
			.node;
		const targets: unknown[] = [];
		const setChannelPolicy = engine.setChannelPolicy as (
			...args: unknown[]
		) => void;
		engine.setChannelPolicy = (...args: unknown[]): void => {
			targets.push(args[0]);
			setChannelPolicy.apply(engine, args);
		};
		try {
			const refused = await request(port, 'POST', '/channel/update-policy', {
				channelId: 'all',
				feeBaseMsat: 0
			});
			expect(refused.status).to.equal(400);
			expect((refused.body.error as { code: string }).code).to.equal(
				'INVALID_PARAMS'
			);
			expect(targets).to.deep.equal([]);

			const bulk = await request(port, 'POST', '/channel/update-policy', {
				all: true,
				feeBaseMsat: 0
			});
			expect(bulk.status).to.equal(200);
			expect(targets).to.deep.equal(['all']);
		} finally {
			engine.setChannelPolicy = setChannelPolicy;
		}
	});

	it('still answers a well-formed unknown id as not found', async () => {
		const res = await request(
			port,
			'GET',
			`/channel/health?channelId=${CHANNEL_ID}`
		);
		expect(res.status).to.equal(404);
	});
});
