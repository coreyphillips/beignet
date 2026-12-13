/**
 * #2151 E1b, contract B6 V (sections B1, B2 and B5, with v1.1's S7 and N2):
 * `ChannelInfo.conversion` passes through `toChannelInfo`, `GET /channel`
 * and `GET /channels` unchanged; the OpenAPI channel schema lists its
 * fifteen properties; the README and the conversion doc name it.
 *
 * A daemon starts offline, as conversion-start.test.ts starts one, and the
 * engine's `getChannel` and `listChannels` are stubbed on
 * `daemon.node.node` with rows that carry a status. On a tree without the
 * field `toChannelInfo` drops it, so each pass-through case fails.
 */

import { expect } from 'chai';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { AddressInfo } from 'net';
import { BeignetNode } from '../../src/cli/beignet-node';
import { IStartedDaemon, startDaemon } from '../../src/cli/daemon';
import { getOpenApiSpec } from '../../src/cli/openapi';

const MNEMONIC =
	'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const REPO_ROOT = path.resolve(__dirname, '..', '..');

const CHANNEL = 'cd'.repeat(32);
const OTHER = 'ce'.repeat(32);
const PEER = '02' + '11'.repeat(32);

/** B2's fifteen properties, in its order. */
const PROPERTIES = [
	'state',
	'attempt',
	'direction',
	'giver',
	'isInitiator',
	'agreementDigest',
	'candidateTxid',
	'reason',
	'orphan',
	'unanswered',
	'conflicted',
	'bumpTxid',
	'cancelTxid',
	'held',
	'revertedConfirmed'
] as const;

const STATES = [
	'pending',
	'withdrawn',
	'released',
	'funded',
	'cancelled',
	'adopted',
	'reverted',
	'parent-closed',
	'stuck',
	'unreadable'
];

/** A status with every one of the fifteen properties, which a pass-through must keep as it is. */
const FULL: Record<string, unknown> = {
	state: 'cancelled',
	attempt: 'a1'.repeat(32),
	direction: 'to-asset',
	giver: 'acceptor',
	isInitiator: false,
	agreementDigest: 'b2'.repeat(32),
	candidateTxid: 'c3'.repeat(32),
	reason: 'Asset conversion withdrawn',
	orphan: true,
	unanswered: true,
	conflicted: true,
	bumpTxid: 'd4'.repeat(32),
	cancelTxid: 'e5'.repeat(32),
	held: true,
	revertedConfirmed: true
};
const UNREADABLE = { state: 'unreadable' };

/** B5's status sentence, appended to the retry sentence in the README and the OpenAPI description. */
const STATUS_SENTENCE =
	"GET /channel's conversion is pending with its attempt, and an end before its record is withdrawn with the reason.";
const RETRY_END =
	'A retry after the attempt ended starts a new attempt under the same reference.';
/** N2's rewrite of the conversion doc's sentence. */
const N2_OLD = 'There is no typed event or listing field yet.';
const N2_NEW =
	"The channel listing's `conversion` reads `reverted` (E1); there is no typed event.";

/** An engine listing row of channel `id` with `conversion`, as `IChannelInfo` carries it. */
function engineRow(id: string, conversion?: unknown): Record<string, unknown> {
	return {
		channelId: Buffer.from(id, 'hex'),
		peerPubkey: PEER,
		state: 'NORMAL',
		localBalanceMsat: 50_000_000n,
		remoteBalanceMsat: 40_000_000n,
		fundingSatoshis: 90_000n,
		isPrivate: true,
		...(conversion !== undefined && { conversion })
	};
}

function get(
	port: number,
	route: string
): Promise<{ status: number; body: Record<string, unknown> }> {
	return new Promise((resolve, reject): void => {
		http
			.get({ hostname: '127.0.0.1', port, path: route }, (res): void => {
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
			})
			.on('error', reject);
	});
}

const dataOf = (body: Record<string, unknown>): unknown =>
	'result' in body ? body.result : body;

describe('Conversion status (#2151 E1b, V: the listing field through the CLI, the daemon and the OpenAPI)', function () {
	this.timeout(120_000);

	const dataDir = fs.mkdtempSync(
		path.join(os.tmpdir(), 'beignet-conversion-status-')
	);
	let daemon: IStartedDaemon;
	let port: number;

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
	});

	beforeEach((): void => {
		const e = engine();
		const rows = [engineRow(CHANNEL, FULL), engineRow(OTHER)];
		e.getChannel = (id: Buffer): Record<string, unknown> | undefined =>
			rows.find((r) => (r.channelId as Buffer).equals(id));
		e.listChannels = (): Record<string, unknown>[] => rows;
	});

	afterEach((): void => {
		const e = engine();
		delete e.getChannel;
		delete e.listChannels;
	});

	after(async (): Promise<void> => {
		await daemon?.stop();
		fs.rmSync(dataDir, { recursive: true, force: true });
	});

	it('V1. toChannelInfo carries the status as the engine lists it, a copy, and no key on a row without one (B1)', (): void => {
		const status = { ...UNREADABLE };
		const bn = Object.assign(Object.create(BeignetNode.prototype), {
			node: {
				getChannel: (): Record<string, unknown> => engineRow(CHANNEL, status),
				listChannels: (): Record<string, unknown>[] => [
					engineRow(CHANNEL, FULL),
					engineRow(OTHER)
				],
				peerSupportsSplicing: (): null => null,
				getFforEpoch: (): undefined => undefined
			},
			networkName: 'regtest'
		}) as BeignetNode;
		const one = bn.getChannel(CHANNEL) as unknown as Record<string, unknown>;
		expect(one.conversion, 'getChannel').to.deep.equal(UNREADABLE);
		expect(one.conversion, 'a copy').to.not.equal(status);
		const all = bn.listChannels() as unknown as Record<string, unknown>[];
		expect(all[0].conversion, 'all fifteen properties').to.deep.equal(FULL);
		expect('conversion' in all[1], 'no status, no key').to.equal(false);
	});

	it('V2. GET /channel and GET /channels answer the status unchanged', async (): Promise<void> => {
		const one = await get(port, '/channel?channelId=' + CHANNEL);
		expect(one.status).to.equal(200);
		expect(
			(dataOf(one.body) as Record<string, unknown>).conversion,
			'GET /channel'
		).to.deep.equal(FULL);
		const other = await get(port, '/channel?channelId=' + OTHER);
		expect(
			'conversion' in (dataOf(other.body) as Record<string, unknown>),
			'no status, no key'
		).to.equal(false);
		const all = await get(port, '/channels');
		expect(all.status).to.equal(200);
		const rows = dataOf(all.body) as Record<string, unknown>[];
		expect(
			rows.map((r) => r.conversion),
			'GET /channels'
		).to.deep.equal([FULL, undefined]);
	});

	it('V3. the OpenAPI channel schema lists the fifteen properties beside auxiliary, with the ten states (B5)', (): void => {
		const spec = getOpenApiSpec() as {
			components: {
				schemas: Record<
					string,
					{ properties: Record<string, Record<string, unknown>> }
				>;
			};
		};
		const props = spec.components.schemas.ChannelInfo.properties;
		const keys = Object.keys(props);
		expect(keys[keys.indexOf('auxiliary') + 1], 'beside auxiliary').to.equal(
			'conversion'
		);
		const conversion = props.conversion as {
			type: string;
			description: string;
			properties: Record<string, { type: string; enum?: string[] }>;
			required?: string[];
		};
		expect(conversion.type).to.equal('object');
		expect(conversion.description).to.be.a('string').and.not.equal('');
		expect(Object.keys(conversion.properties), 'fifteen').to.deep.equal([
			...PROPERTIES
		]);
		expect(conversion.required).to.deep.equal(['state']);
		expect(conversion.properties.state.enum, 'the states').to.deep.equal(
			STATES
		);
		expect(conversion.properties.direction.enum).to.deep.equal([
			'to-plain',
			'to-asset'
		]);
		expect(conversion.properties.giver.enum).to.deep.equal([
			'opener',
			'acceptor'
		]);
		const types = Object.fromEntries(
			PROPERTIES.map((k) => [k, conversion.properties[k].type])
		);
		expect(types).to.deep.equal({
			state: 'string',
			attempt: 'string',
			direction: 'string',
			giver: 'string',
			isInitiator: 'boolean',
			agreementDigest: 'string',
			candidateTxid: 'string',
			reason: 'string',
			orphan: 'boolean',
			unanswered: 'boolean',
			conflicted: 'boolean',
			bumpTxid: 'string',
			cancelTxid: 'string',
			held: 'boolean',
			revertedConfirmed: 'boolean'
		});
	});

	it("V4. the status sentence follows the retry sentence in the start's OpenAPI description and README block; the README's ChannelInfo names conversion; the conversion doc's N2 sentence is rewritten", (): void => {
		const spec = getOpenApiSpec() as {
			paths: Record<string, { post: { description: string } }>;
		};
		const description =
			spec.paths['/channel/conversion-start'].post.description;
		expect(description, 'OpenAPI').to.include(
			RETRY_END + ' ' + STATUS_SENTENCE
		);
		const readme = fs.readFileSync(
			path.join(REPO_ROOT, 'src', 'cli', 'README.md'),
			'utf8'
		);
		const block = readme.slice(
			readme.indexOf('beignet channel conversion-start <channelId>'),
			readme.indexOf(
				'```',
				readme.indexOf('beignet channel conversion-start <channelId>')
			)
		);
		const prose = block
			.split('\n')
			.filter((l) => l.startsWith('#'))
			.map((l) => l.replace(/^# ?/, ''))
			.join(' ');
		expect(prose, 'README command block').to.include(
			RETRY_END + ' ' + STATUS_SENTENCE
		);
		const info = readme.slice(
			readme.indexOf('interface ChannelInfo {'),
			readme.indexOf('interface InvoiceInfo {')
		);
		expect(info, 'the ChannelInfo block').to.match(/\n {2}conversion\?: \{/);
		for (const state of STATES)
			expect(info, 'names ' + state).to.include("'" + state + "'");
		const doc = fs.readFileSync(
			path.join(REPO_ROOT, 'docs', 'ASSET-CONVERSION-SPLICE.md'),
			'utf8'
		);
		expect(doc, 'N2: the old sentence').to.not.include(N2_OLD);
		expect(doc, 'N2: the new sentence').to.include(N2_NEW);
	});
});
