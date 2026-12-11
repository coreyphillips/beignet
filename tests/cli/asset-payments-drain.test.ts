/**
 * #2187 Step 6d, contract section 11 with v1.1 (MUST-2, SHOULD-1, NIT-6):
 * the drained stop as the daemon and its embedders see it.
 *
 * - C1 (daemon stop world, NIT-6): `POST /stop` with `drain` and
 *   `drainTimeoutMs: 100` answers `held` with the stubbed read's channel
 *   and holds, and `timedOut: true`; a clear read answers `held: []` and
 *   `timedOut: false`; a read that throws answers the zero id with
 *   `['unreadable']` (MUST-2's D9b); without `drain` neither field.
 * - C2: `hasPendingPayments()` is true while `assetPaymentsDrain` lists
 *   one, passes the draining flag as `move`, is true when the read throws
 *   (MUST-2), and a node without asset channels never calls it;
 *   `drainHolds()` lists hex ids, `[]` without asset channels.
 * - C3: the OpenAPI `/stop` response lists `held` and `timedOut`.
 *
 * Offline, as `daemon-stop-shutdown.test.ts` and `asset-forwards.test.ts`:
 * no chain and no channel. The node's read is stubbed; the read itself is
 * the lightning tests' (`asset-payments-drain*.test.ts`).
 */

import { expect } from 'chai';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { AddressInfo } from 'net';
import { BeignetNode } from '../../src/cli/beignet-node';
import { startDaemon, IStartedDaemon } from '../../src/cli/daemon';
import {
	EXTENSION_API_VERSION,
	IBeignetExtension
} from '../../src/cli/extension';
import { getOpenApiSpec } from '../../src/cli/openapi';
import { MemoryStorage } from '../../src/lightning/storage/memory-storage';
import { referenceProvider } from '../lightning/helpers/auxiliary-pair';

const MNEMONIC =
	'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const TOKEN = 'asset-payments-drain-token';

const BOOT = {
	mnemonic: MNEMONIC,
	network: 'regtest' as const,
	logLevel: 'silent' as const,
	rapidGossipSync: false,
	autoGossipSync: false,
	electrumHost: '127.0.0.1',
	electrumPort: 65529,
	electrumTls: false
};

const CHANNEL = Buffer.alloc(32, 0x6d);
const ZERO = '00'.repeat(32);

/** Fail cleanly where the build lacks a member of the step. */
function notImplemented(name: string): never {
	throw new Error('not implemented: ' + name);
}

interface IDrainEntry {
	channelId: Buffer;
	holds: string[];
}

/** BeignetNode's new `drainHolds()` (1.3 with v1.1 MUST-2). */
function drainHoldsOf(
	node: BeignetNode
): { channelId: string; holds: string[] }[] {
	const f = (node as unknown as Record<string, unknown>).drainHolds as
		| (() => { channelId: string; holds: string[] }[])
		| undefined;
	if (typeof f !== 'function') notImplemented('drainHolds');
	return f.call(node);
}

/** The read the engine answers, stubbed on the node, with the `move` of each call. */
interface IStubbedRead {
	answer: () => IDrainEntry[];
	moves: boolean[];
}
function stubDrain(
	node: BeignetNode,
	answer: () => IDrainEntry[]
): IStubbedRead {
	const read: IStubbedRead = { answer, moves: [] };
	(node.getNode() as unknown as Record<string, unknown>).assetPaymentsDrain = (
		move: boolean
	): IDrainEntry[] => {
		read.moves.push(move);
		return read.answer();
	};
	return read;
}

/** An extension that supplies the node's asset channels, and nothing else. */
const assets = (): IBeignetExtension => ({
	id: 'assets',
	version: '1.0.0',
	api: EXTENSION_API_VERSION,
	attach: () => ({
		auxiliaryChannels: {
			provider: referenceProvider(),
			resolveIncoming: (): undefined => undefined
		}
	})
});

function bootDaemon(tmpDir: string): Promise<IStartedDaemon> {
	return startDaemon({
		...BOOT,
		dataDir: tmpDir,
		daemonPort: 0,
		apiToken: TOKEN
	});
}

function isDestroyed(daemon: IStartedDaemon): boolean {
	return (daemon.node as unknown as { destroyed: boolean }).destroyed;
}

async function waitFor(
	condition: () => boolean,
	timeoutMs = 10_000
): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!condition()) {
		if (Date.now() > deadline) throw new Error('waitFor timed out');
		await new Promise((resolve): void => {
			setTimeout(resolve, 25);
		});
	}
}

function request(
	port: number,
	urlPath: string,
	body: Record<string, unknown>
): Promise<{ status: number; body: Record<string, unknown> }> {
	return new Promise((resolve, reject): void => {
		const payload = JSON.stringify(body);
		const req = http.request(
			{
				hostname: '127.0.0.1',
				port,
				path: urlPath,
				method: 'POST',
				headers: {
					Authorization: `Bearer ${TOKEN}`,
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
		req.write(payload);
		req.end();
	});
}

describe('Routed asset payments: the drained stop in the daemon (#2187 Step 6d, section 11 with v1.1, C1 to C3)', function () {
	this.timeout(120_000);

	describe('C1 (NIT-6): POST /stop in the daemon stop world', function () {
		let tmpDir: string;
		let daemon: IStartedDaemon | undefined;

		beforeEach(async function () {
			tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beignet-6d-drain-'));
			daemon = await bootDaemon(tmpDir);
		});

		afterEach(async function () {
			daemon?.server.close();
			await daemon?.node.destroy();
			daemon = undefined;
			fs.rmSync(tmpDir, { recursive: true, force: true });
		});

		/** Stop the daemon with `body`, and wait for its teardown. */
		const stopWith = async (
			body: Record<string, unknown>
		): Promise<Record<string, unknown>> => {
			const port = (daemon!.server.address() as AddressInfo).port;
			const res = await request(port, '/stop', body);
			expect(res.status).to.equal(200);
			expect(res.body.ok).to.equal(true);
			await waitFor(
				(): boolean => isDestroyed(daemon!) && !daemon!.server.listening
			);
			return res.body.result as Record<string, unknown>;
		};

		const gated = (): BeignetNode => {
			const node = daemon!.node;
			(
				node as unknown as { _gatesAssetPayments: boolean }
			)._gatesAssetPayments = true;
			return node;
		};

		it("C1 (a). a channel still held at drainTimeoutMs: held names it with the read's holds, timedOut true", async () => {
			const read = stubDrain(gated(), (): IDrainEntry[] => [
				{ channelId: CHANNEL, holds: ['outbox', 'reconnect'] }
			]);
			const result = await stopWith({ drain: true, drainTimeoutMs: 100 });
			expect(result).to.deep.equal({
				stopped: true,
				drained: true,
				timedOut: true,
				held: [
					{ channelId: CHANNEL.toString('hex'), holds: ['outbox', 'reconnect'] }
				]
			});
			// The poll moves (it drains); drainHolds reads with move false.
			expect(read.moves).to.include(true);
			expect(read.moves.at(-1)).to.equal(false);
		});

		it('C1 (b). a clear read: held [] and timedOut false', async () => {
			stubDrain(gated(), (): IDrainEntry[] => []);
			const result = await stopWith({ drain: true, drainTimeoutMs: 100 });
			expect(result).to.deep.equal({
				stopped: true,
				drained: true,
				timedOut: false,
				held: []
			});
		});

		it("C1 (c) (MUST-2's D9b). a read that throws holds: held lists the zero id with ['unreadable'], timedOut true", async () => {
			stubDrain(gated(), (): IDrainEntry[] => {
				throw new Error('the store is locked');
			});
			const result = await stopWith({ drain: true, drainTimeoutMs: 100 });
			expect(result).to.deep.equal({
				stopped: true,
				drained: true,
				timedOut: true,
				held: [{ channelId: ZERO, holds: ['unreadable'] }]
			});
		});

		it("C1 (e) (pin, v1.1 SHOULD-1; the worker's mutants log names its mutant). timedOut is the last poll's answer: a read that clears after the first poll ends the wait clear", async () => {
			let polls = 0;
			stubDrain(gated(), (): IDrainEntry[] =>
				polls++ === 0 ? [{ channelId: CHANNEL, holds: ['outbox'] }] : []
			);
			const result = await stopWith({ drain: true, drainTimeoutMs: 10_000 });
			expect(result).to.deep.equal({
				stopped: true,
				drained: true,
				timedOut: false,
				held: []
			});
		});

		it('C1 (d) (guard, green at base; control C1 (a)). without drain: neither held nor timedOut, and no read', async () => {
			const read = stubDrain(gated(), (): IDrainEntry[] => [
				{ channelId: CHANNEL, holds: ['htlcs'] }
			]);
			const result = await stopWith({});
			expect(result).to.deep.equal({ stopped: true, drained: false });
			expect(read.moves).to.deep.equal([]);
		});
	});

	describe('C2: hasPendingPayments() and drainHolds()', function () {
		let node: BeignetNode;
		let others: BeignetNode[];

		beforeEach(async function () {
			others = [];
			node = await BeignetNode.create({
				...BOOT,
				storage: new MemoryStorage(),
				extensions: [assets()]
			});
		});

		afterEach(async function () {
			await node?.destroy();
			for (const other of others) await other.destroy();
		});

		it('C2 (a). true while the read lists one, false when it lists none, with the draining flag as move', () => {
			let listed: IDrainEntry[] = [{ channelId: CHANNEL, holds: ['htlcs'] }];
			const read = stubDrain(node, (): IDrainEntry[] => listed);
			expect(node.hasPendingPayments(), 'listed, not draining').to.equal(true);
			node.setDraining(true);
			expect(node.hasPendingPayments(), 'listed, draining').to.equal(true);
			listed = [];
			expect(node.hasPendingPayments(), 'none listed').to.equal(false);
			node.setDraining(false);
			expect(node.hasPendingPayments(), 'none listed').to.equal(false);
			expect(read.moves).to.deep.equal([false, true, true, false]);
		});

		it("C2 (b) (MUST-2). a read that throws holds: hasPendingPayments() true, drainHolds() the zero id with ['unreadable']", () => {
			stubDrain(node, (): IDrainEntry[] => {
				throw new Error('the store is locked');
			});
			node.setDraining(true);
			expect(node.hasPendingPayments()).to.equal(true);
			expect(drainHoldsOf(node)).to.deep.equal([
				{ channelId: ZERO, holds: ['unreadable'] }
			]);
		});

		it('C2 (c). drainHolds() lists hex ids and reads with move false', () => {
			const read = stubDrain(node, (): IDrainEntry[] => [
				{ channelId: CHANNEL, holds: ['undeliveredOutcomes', 'chainClaims'] }
			]);
			node.setDraining(true);
			expect(drainHoldsOf(node)).to.deep.equal([
				{
					channelId: CHANNEL.toString('hex'),
					holds: ['undeliveredOutcomes', 'chainClaims']
				}
			]);
			expect(read.moves).to.deep.equal([false]);
		});

		it('C2 (d). a node without asset channels never reads it: hasPendingPayments() false, drainHolds() []', async () => {
			const plain = await BeignetNode.create({
				...BOOT,
				storage: new MemoryStorage()
			});
			others.push(plain);
			const read = stubDrain(plain, (): IDrainEntry[] => [
				{ channelId: CHANNEL, holds: ['htlcs'] }
			]);
			plain.setDraining(true);
			expect(plain.hasPendingPayments()).to.equal(false);
			expect(drainHoldsOf(plain)).to.deep.equal([]);
			expect(read.moves).to.deep.equal([]);
		});
	});

	it('C3. the OpenAPI /stop response lists held and timedOut', () => {
		const spec = getOpenApiSpec() as {
			paths: Record<string, Record<string, unknown>>;
		};
		const post = spec.paths['/stop'].post as {
			responses: Record<
				string,
				{
					content: {
						'application/json': {
							schema: { properties: Record<string, unknown> };
						};
					};
				}
			>;
		};
		const schema = post.responses['200'].content['application/json'].schema;
		const text = JSON.stringify(schema);
		expect(text, 'held').to.contain('"held"');
		expect(text, 'timedOut').to.contain('"timedOut"');
		expect(text, 'held item').to.contain('"channelId"');
		expect(text, 'held item').to.contain('"holds"');
	});
});
