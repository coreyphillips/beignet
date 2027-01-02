/**
 * Every route that opens a channel takes `announce: false`, and hands it to
 * the engine as it is.
 */
import { expect } from 'chai';
import * as fs from 'fs';
import type * as http from 'http';
import type { AddressInfo } from 'net';
import * as os from 'os';
import * as path from 'path';
import type { BeignetNode } from '../../src/cli/beignet-node';
import { startDaemon } from '../../src/cli/daemon';
import { BeignetError } from '../../src/cli/errors';
import { getOpenApiSpec } from '../../src/cli/openapi';
import type { Channel } from '../../src/lightning/channel/channel';
import type { LightningNode } from '../../src/lightning/node/lightning-node';

const pubkey = '02' + 'ab'.repeat(32);

describe('The routes that open a channel, for one that is not announced', function () {
	this.timeout(30_000);
	let dir: string;
	let server: http.Server;
	let node: BeignetNode;
	let asked: unknown[];
	before(async () => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'beignet-unannounced-'));
		({ server, node } = await startDaemon({
			network: 'regtest',
			dataDir: dir,
			daemonPort: 0,
			logLevel: 'silent',
			electrumHost: '127.0.0.1',
			electrumPort: 65528,
			electrumTls: false
		}));
		node.connectPeer = async (): Promise<never> => undefined as never;
		const { node: engine } = node as unknown as { node: LightningNode };
		const { openChannel, openChannelV2 } = engine;
		/** The engine is asked, and no peer is there. It refuses a wrong word itself. */
		const ask = (announce: unknown, open: () => Channel): Channel => {
			asked.push(announce);
			if (announce === undefined || typeof announce === 'boolean')
				throw new BeignetError('PEER_NOT_CONNECTED', 'Not connected to peer');
			return open();
		};
		engine.openChannel = (...args): Channel =>
			ask(args[6], () => openChannel.apply(engine, args));
		engine.openChannelV2 = (...args): Channel =>
			ask(args[1].announce, () => openChannelV2.apply(engine, args));
	});
	after(async () => {
		await node.destroy();
		server.close();
		fs.rmSync(dir, { recursive: true, force: true });
	});
	beforeEach(() => {
		asked = [];
	});

	for (const route of [
		'/channel/open',
		'/channel/open-and-wait',
		'/channel/connect-and-open',
		'/channel/open-v2'
	]) {
		const post = async (
			announce?: unknown
		): Promise<{ status: number; code?: string }> => {
			const { port } = server.address() as AddressInfo;
			const answer = await fetch(`http://127.0.0.1:${port}${route}`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					pubkey,
					amountSats: 100_000,
					...(route === '/channel/connect-and-open' && {
						host: '127.0.0.1',
						port: 9735
					}),
					announce
				})
			});
			const { error } = (await answer.json()) as { error?: { code: string } };
			return { status: answer.status, code: error?.code };
		};
		it(`${route} takes announce`, async () => {
			for (const announce of [false, true, undefined])
				expect((await post(announce)).code).to.equal('PEER_NOT_CONNECTED');
			expect(asked).to.deep.equal([false, true, undefined]);
			for (const announce of ['false', 0, null])
				expect(await post(announce)).to.deep.equal({
					status: 400,
					code: 'INVALID_PARAMS'
				});
			const { paths } = getOpenApiSpec() as {
				paths: Record<string, { post: unknown }>;
			};
			expect(JSON.stringify(paths[route].post)).to.include('"announce"');
		});
	}
});
