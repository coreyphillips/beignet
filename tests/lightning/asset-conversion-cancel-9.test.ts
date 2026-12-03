/**
 * #2151 Step 6c1, contract section 13 T8 and T9 (v1.1 item 1, v1.2 item
 * 3): the node's own `find`, which keys the giver's timeout lookup on the
 * parent's funding script and reads an absence only from a history that
 * lists the parent. It runs on a node built with `Object.create`, on the
 * model of 6b's asset-conversion-conflict-9, whose chain watcher and
 * backend are a real `ElectrumBackend` over a stubbed client (the review's
 * probe R3), and is reached as the manager's chain port through
 * `conversionChainOf`. The pairs are not used: the check is the node's.
 */
import { EventEmitter } from 'events';
import { expect } from 'chai';
import sinon from 'sinon';
import { LightningNode } from '../../src/lightning/node/lightning-node';
import {
	ChainBackendUnavailableError,
	ChainWatcher,
	computeScriptHash
} from '../../src/lightning/chain/chain-watcher';
import { ElectrumBackend } from '../../src/lightning/chain/electrum-backend';
import { conversionChainOf } from '../../src/lightning/channel/asset-conversion-conflict';
import type { ChannelManager } from '../../src/lightning/channel/channel-manager';
import { findOf, fetchOf } from './helpers/conversion-cancel';

const SCRIPT = Buffer.from('5120' + '3c'.repeat(32), 'hex');
const PARENT = '0a1b2c3d'.repeat(8);
const CANDIDATE = '4e5f6a7b'.repeat(8);
const OTHER = '8c9daebf'.repeat(8);
const RAW = Buffer.from('02000000000100000000', 'hex');

const ok = <T>(value: T): unknown => ({
	isErr: (): boolean => false,
	isOk: (): boolean => true,
	value
});

/** One script hash's answer, as rn-electrum-client hands back a batch entry. */
type Entry =
	| { result: { tx_hash: string; height: number }[] }
	| { error: { code: number; message: string } };

interface INodeView {
	wireChainWatcherEvents(): void;
}

/**
 * How the client answers a transaction: its hex; a definite miss (an
 * entry without hex that the client says is no transaction); or no answer
 * (the backend is unavailable).
 */
type TxAnswer = 'hex' | 'miss' | 'down';

/** A node whose watcher and backend are an ElectrumBackend over a client answering `entry`. */
function nodeOver(
	entry: () => Entry,
	tx: () => TxAnswer = (): TxAnswer => 'hex'
): {
	port: unknown;
	asked: string[][];
	stop(): void;
} {
	const asked: string[][] = [];
	const client = {
		getAddressScriptHashesHistory: async (
			hashes: string[]
		): Promise<unknown> => {
			asked.push([...hashes]);
			return ok({
				error: false,
				data: [
					{ jsonrpc: '2.0', id: 1, param: hashes[0], data: {}, ...entry() }
				]
			});
		},
		getTransactions: async ({
			txHashes
		}: {
			txHashes: { tx_hash: string }[];
		}): Promise<unknown> =>
			tx() === 'down'
				? {
						isErr: (): boolean => true,
						isOk: (): boolean => false,
						error: 'socket closed'
				  }
				: ok({
						error: false,
						data: txHashes.map(
							(t): Record<string, unknown> => ({
								id: 1,
								jsonrpc: '2.0',
								param: t.tx_hash,
								data: { tx_hash: t.tx_hash },
								result:
									tx() === 'miss'
										? { txid: t.tx_hash }
										: { txid: t.tx_hash, hex: RAW.toString('hex') }
							})
						)
				  }),
		transactionExists: (): boolean => tx() !== 'miss'
	};
	const backend = new ElectrumBackend(client as never, 1000);
	const cm = Object.assign(new EventEmitter(), {
		getChannel: (): undefined => undefined
	});
	const watcher = new ChainWatcher({
		backend,
		channelManager: cm,
		missingDebounceMs: 0
	} as never);
	watcher.on('error', (): undefined => undefined);
	const node = Object.assign(Object.create(LightningNode.prototype), {
		channelManager: cm,
		chainWatcher: watcher,
		_chainBackend: backend,
		emitStructuredLog: (): void => undefined
	}) as unknown as INodeView;
	node.wireChainWatcherEvents();
	return {
		port: conversionChainOf(cm as unknown as ChannelManager),
		asked,
		stop: (): void => watcher.stop()
	};
}

/** The lookup's answer: 'found', 'absent' or 'throws'. */
async function lookup(port: unknown): Promise<string> {
	const find = findOf(port);
	try {
		const raw = await find(CANDIDATE, PARENT, SCRIPT);
		return raw ? 'found ' + raw.toString('hex') : 'absent';
	} catch {
		return 'throws';
	}
}

describe("Asset conversion cancel 9 (#2151 Step 6c1, T8 and T9: the node's find)", function () {
	this.timeout(60000);
	afterEach(() => sinon.restore());

	it("T8. a history whose entry carries a server error reads as a failed lookup, never an absence; the lookup asks the parent script's hash (v1.1 item 1, v1.2 item 3)", async () => {
		const n = nodeOver(
			(): Entry => ({ error: { code: -32600, message: 'history too large' } })
		);
		try {
			expect(await lookup(n.port), 'an entry error').to.equal('throws');
			expect(n.asked, "the parent script's hash").to.deep.equal([
				[computeScriptHash(SCRIPT)]
			]);
		} finally {
			n.stop();
		}
	});

	it('T9. a history that does not list the parent is a failed lookup; one that lists it without the candidate is an absence; a listed candidate at height 0, -1 or a block is found (v1.1 item 1, v1.2 item 3)', async () => {
		let rows: { tx_hash: string; height: number }[] = [];
		const n = nodeOver((): Entry => ({ result: rows }));
		try {
			rows = [{ tx_hash: OTHER, height: 600_000 }];
			expect(await lookup(n.port), 'no parent').to.equal('throws');
			rows = [];
			expect(await lookup(n.port), 'an empty history').to.equal('throws');
			rows = [{ tx_hash: PARENT, height: 599_990 }];
			expect(await lookup(n.port), 'the parent alone').to.equal('absent');
			for (const height of [0, -1, 600_001]) {
				rows = [
					{ tx_hash: PARENT, height: 599_990 },
					{ tx_hash: CANDIDATE, height }
				];
				expect(await lookup(n.port), 'the candidate at ' + height).to.equal(
					'found ' + RAW.toString('hex')
				);
			}
			const fetch = fetchOf(n.port);
			expect(
				(await fetch(OTHER))?.toString('hex'),
				"fetch: the backend's transaction"
			).to.equal(RAW.toString('hex'));
		} finally {
			n.stop();
		}
	});

	it("T9b. fetch answers null when the server says it has no such transaction, and throws when the backend cannot answer (v1.1 item 8, the diff review's SHOULD-2)", async () => {
		let answer: TxAnswer = 'miss';
		const n = nodeOver(
			(): Entry => ({ result: [] }),
			(): TxAnswer => answer
		);
		try {
			const fetch = fetchOf(n.port);
			expect(await fetch(OTHER), 'a definite miss').to.equal(null);
			answer = 'down';
			let thrown: unknown;
			try {
				await fetch(OTHER);
			} catch (e) {
				thrown = e;
			}
			expect(thrown, 'the backend is unavailable').to.be.instanceOf(
				ChainBackendUnavailableError
			);
			answer = 'hex';
			expect(
				(await fetch(OTHER))?.toString('hex'),
				'positive control: the transaction'
			).to.equal(RAW.toString('hex'));
		} finally {
			n.stop();
		}
	});
});
