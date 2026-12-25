/**
 * #2241: `channel conversion-replace`, its route, its error code and its
 * OpenAPI entry. The daemon starts offline, and the engine's `getChannel`
 * and `replaceConversion` are stubbed on it, as conversion-bump.test.ts
 * stubs the bump's.
 */

import { expect } from 'chai';
import * as fs from 'fs';
import { AddressInfo } from 'net';
import * as os from 'os';
import * as path from 'path';
import { ROUTE_SCOPES } from '../../src/cli/auth';
import { IStartedDaemon, startDaemon } from '../../src/cli/daemon';
import { getOpenApiSpec } from '../../src/cli/openapi';
import { ROUTES } from '../../src/cli/routes';
import {
	ASSET_CONVERSION_REPLACE_TEXTS,
	ASSET_CONVERSION_START_TEXTS
} from '../../src/lightning/channel/asset-conversion-transport';

const MNEMONIC =
	'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const CHANNEL = 'cd'.repeat(32);
const ROUTE = '/channel/conversion-replace';
const RESULT = {
	replacing: true,
	channelId: CHANNEL,
	attempt: '11'.repeat(32),
	termsDigest: '22'.repeat(32),
	direction: 'to-plain',
	candidateTxid: '33'.repeat(32),
	feeratePerKw: 525
};

interface IAnswer {
	ok: boolean;
	result?: unknown;
	error?: { code: string; message: string };
}

describe('Conversion replacement (#2241): the route and the node method', function () {
	this.timeout(60_000);

	const dataDir = fs.mkdtempSync(
		path.join(os.tmpdir(), 'beignet-conversion-replace-')
	);
	let daemon: IStartedDaemon;
	let port: number;
	const calls: Array<[string, unknown]> = [];
	let answer: () => Promise<unknown>;

	const engine = (): Record<string, unknown> =>
		(daemon.node as unknown as { node: Record<string, unknown> }).node;

	const post = async (
		body: Record<string, unknown>
	): Promise<{ status: number; json: IAnswer }> => {
		const res = await fetch(`http://127.0.0.1:${port}${ROUTE}`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(body)
		});
		return { status: res.status, json: (await res.json()) as IAnswer };
	};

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
	});

	beforeEach((): void => {
		calls.length = 0;
		answer = async (): Promise<unknown> => RESULT;
		const e = engine();
		e.getChannel = (id: Buffer): unknown =>
			id.toString('hex') === CHANNEL ? { channelId: id } : undefined;
		e.replaceConversion = async (
			id: Buffer,
			options?: unknown
		): Promise<unknown> => {
			calls.push([id.toString('hex'), options]);
			return answer();
		};
	});

	after(async (): Promise<void> => {
		await daemon?.stop();
		fs.rmSync(dataDir, { recursive: true, force: true });
	});

	it('is admin only, and the OpenAPI entry names its answers', () => {
		const row = ROUTES.find((r) => r.path === ROUTE);
		expect(row).to.deep.equal({ method: 'POST', path: ROUTE, scopes: [] });
		expect(ROUTE_SCOPES[`POST ${ROUTE}`]).to.deep.equal([]);
		const spec = getOpenApiSpec() as {
			paths: Record<string, { post: { responses: Record<string, unknown> } }>;
		};
		expect(Object.keys(spec.paths[ROUTE].post.responses)).to.deep.equal([
			'200',
			'400',
			'404',
			'409'
		]);
	});

	it("passes the engine's result through, with the rate in sat/kw", async () => {
		const out = await post({ channelId: CHANNEL, satsPerVbyte: 2.1 });
		expect(out.status).to.equal(200);
		expect(out.json.result).to.deep.equal(RESULT);
		expect(calls[0]).to.deep.equal([CHANNEL, { feeratePerKw: 525 }]);
		await post({ channelId: CHANNEL });
		expect(calls[1][1] ?? {}).to.not.have.property('feeratePerKw');
	});

	it('refuses a missing id, a bad rate and an unknown channel before the engine', async () => {
		for (const [body, status, code] of [
			[{}, 400, 'INVALID_PARAMS'],
			[{ channelId: CHANNEL, satsPerVbyte: 0 }, 400, 'INVALID_PARAMS'],
			[{ channelId: CHANNEL, satsPerVbyte: 1001 }, 400, 'INVALID_PARAMS'],
			[{ channelId: 'ab'.repeat(32) }, 404, 'CHANNEL_NOT_FOUND']
		] as const) {
			const out = await post(body);
			expect(out.status).to.equal(status);
			expect(out.json.error?.code).to.equal(code);
		}
		expect(calls).to.deep.equal([]);
	});

	it("answers an engine refusal as 409 with its text, and any other error as the daemon's 500", async () => {
		const X = ASSET_CONVERSION_REPLACE_TEXTS;
		const texts = [
			...Object.values(X).filter((v): v is never => typeof v === 'string'),
			X.below(1042),
			X.fee(2500n),
			ASSET_CONVERSION_START_TEXTS.otherAttempt
		];
		for (const text of texts) {
			answer = async (): Promise<unknown> => {
				throw new Error(text);
			};
			const out = await post({ channelId: CHANNEL });
			expect(out.status, text).to.equal(409);
			expect(out.json.error).to.include({
				code: 'CONVERSION_REPLACE_REFUSED',
				message: text
			});
		}
		answer = async (): Promise<unknown> => {
			throw new Error('disk I/O error');
		};
		expect((await post({ channelId: CHANNEL })).status).to.equal(500);
	});
});
