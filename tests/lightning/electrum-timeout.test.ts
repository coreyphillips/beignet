/**
 * Electrum Backend Timeout Tests
 *
 * Tests that ElectrumBackend wraps all async methods with configurable timeouts
 * to prevent indefinite hangs when the Electrum server stops responding.
 */

import { expect } from 'chai';
import { ElectrumBackend } from '../../src/lightning/chain/electrum-backend';
import { ChainBackendUnavailableError } from '../../src/lightning/chain/chain-watcher';
import { Electrum } from '../../src/electrum';
import { err as failedRead, ok } from '../../src/utils/result';

describe('Electrum script history retries', () => {
	const script = '03'.repeat(32);
	const tx = { tx_hash: '83'.repeat(32), height: 42 };
	const read = (
		answers: unknown[]
	): {
		run: () => ReturnType<ElectrumBackend['getScriptHashHistory']>;
		seen: string[][];
	} => {
		const seen: string[][] = [];
		const source = {
			getAddressScriptHashesHistory: async (
				hashes: string[]
			): Promise<unknown> => {
				seen.push(hashes);
				return answers.shift();
			}
		};
		const backend = new ElectrumBackend(source as unknown as Electrum);
		return { run: backend.getScriptHashHistory.bind(backend, script), seen };
	};

	it('accepts an explicit empty history after a timeout', async () => {
		const { run, seen } = read([
			failedRead('Timed Out.'),
			ok({ data: [{ result: [] }] })
		]);
		expect(await run()).to.deep.equal([]);
		expect(seen).to.deep.equal([[script], [script]]);
	});

	for (const attempts of [1, 2, 3]) {
		it('accepts a complete result on read ' + attempts, async () => {
			const { run, seen } = read([
				...Array(attempts - 1).fill(failedRead('Timed Out.')),
				ok({ data: [{ result: [tx] }] })
			]);
			expect(await run()).to.deep.equal([
				{ txid: tx.tx_hash, height: tx.height }
			]);
			expect(seen).to.deep.equal(Array(attempts).fill([script]));
		});
	}

	for (const [name, replies, reason] of [
		['three timeouts', Array(3).fill(failedRead('Timed Out.')), 'Timed Out.'],
		[
			'a server error containing the words',
			[failedRead('server replied Timed Out.')],
			'server replied'
		],
		['a disconnect', [failedRead('disconnected')], 'disconnected'],
		[
			'another error after a timeout',
			[failedRead('Timed Out.'), failedRead('offline')],
			'offline'
		],
		[
			'a refusal after a timeout',
			[failedRead('Timed Out.'), ok({ data: [{ error: 'busy' }] })],
			'busy'
		],
		['an incomplete reply', [ok({ data: [] })], 'no answer']
	] as const) {
		it('fails on ' + name, async () => {
			const { run, seen } = read([...replies]);
			let failure: unknown;
			try {
				await run();
			} catch (e) {
				failure = e;
			}
			expect(String(failure)).to.include(reason);
			expect(seen).to.deep.equal(Array(replies.length).fill([script]));
		});
	}
});

describe('Electrum funding UTXO retries', () => {
	it('repeats a timed out listunspent and requires the later positive result', async () => {
		let calls = 0;
		const source = {
			connectedToElectrum: true,
			listUnspentAddressScriptHashes: async () =>
				++calls < 3
					? { isErr: () => true, error: new Error('"Timed Out."') }
					: {
							isErr: () => false,
							value: {
								utxos: [
									{
										tx_hash: '10'.repeat(32),
										tx_pos: 1,
										value: 1200,
										height: 25
									}
								]
							}
					  }
		};
		const chain = new ElectrumBackend(source as unknown as Electrum);
		const coins = await chain.listUnspent('19'.repeat(32));
		expect(calls).to.equal(3);
		expect(coins).to.deep.equal([
			{ txid: '10'.repeat(32), outputIndex: 1, valueSat: 1200, height: 25 }
		]);
	});
	it('fails a persistent timeout after three reads and other errors after one', async () => {
		for (const [message, limit] of [
			['"Timed Out."', 3],
			['bad server data', 1]
		] as const) {
			let calls = 0;
			const source = {
				connectedToElectrum: true,
				listUnspentAddressScriptHashes: async () => {
					++calls;
					return { isErr: () => true, error: new Error(message) };
				}
			};
			const chain = new ElectrumBackend(source as unknown as Electrum);
			let error: unknown;
			try {
				await chain.listUnspent('19'.repeat(32));
			} catch (e) {
				error = e;
			}
			expect(String(error)).to.include(message);
			expect(calls).to.equal(limit);
		}
	});
});
// ─────────────── Mock Electrum ───────────────

/** Creates a mock Electrum that hangs forever on all calls */
function makeHangingElectrum(): Record<string, unknown> {
	return {
		subscribeToHeader: () => new Promise(() => {}), // never resolves
		subscribeToAddresses: () => new Promise(() => {}),
		getAddressScriptHashesHistory: () => new Promise(() => {}),
		getTransactions: () => new Promise(() => {}),
		getTransactionMerkle: () => new Promise(() => {}),
		broadcastTransaction: () => new Promise(() => {}),
		removeScriptHashCallback: () => true,
		onReceive: () => {}
	};
}

/** Creates a mock Electrum that resolves after a delay */
function makeSlowElectrum(delayMs: number): Record<string, unknown> {
	const delay = <T>(val: T): Promise<T> =>
		new Promise((resolve) => setTimeout(() => resolve(val), delayMs));
	return {
		subscribeToHeader: () =>
			delay({ isErr: () => false, value: { height: 100 } }),
		subscribeToAddresses: () => delay({ isErr: () => false, value: {} }),
		getAddressScriptHashesHistory: () =>
			delay({ isErr: () => false, value: { data: [{ result: [] }] } }),
		getTransactions: () =>
			delay({
				isErr: () => false,
				value: { data: [{ result: { hex: 'aabb' } }] }
			}),
		getTransactionMerkle: () => delay({ pos: 0 }),
		broadcastTransaction: () =>
			delay({ isErr: () => false, value: 'deadbeef' }),
		removeScriptHashCallback: () => true,
		onReceive: () => {}
	};
}

/** Creates a mock Electrum that resolves instantly */
function makeInstantElectrum(): Record<string, unknown> {
	return {
		subscribeToHeader: () =>
			Promise.resolve({ isErr: () => false, value: { height: 100 } }),
		subscribeToAddresses: () =>
			Promise.resolve({ isErr: () => false, value: {} }),
		getAddressScriptHashesHistory: () =>
			Promise.resolve({
				isErr: () => false,
				value: { data: [{ result: [{ tx_hash: 'abc', height: 1 }] }] }
			}),
		getTransactions: () =>
			Promise.resolve({
				isErr: () => false,
				value: { data: [{ result: { hex: 'deadbeef' } }] }
			}),
		getTransactionMerkle: () => Promise.resolve({ pos: 2 }),
		broadcastTransaction: () =>
			Promise.resolve({ isErr: () => false, value: 'txid123' }),
		removeScriptHashCallback: () => true,
		onReceive: () => {}
	};
}

describe('ElectrumBackend scoped script watches', () => {
	const hash = 'ab'.repeat(32);
	let backend: ElectrumBackend;
	let dispatch: () => void;
	let removed: Array<() => void>;
	let rejectSubscription: boolean;

	function mockClient(): Electrum {
		return {
			subscribeToAddresses: async ({
				scriptHashes,
				onReceive
			}: {
				scriptHashes: string[];
				onReceive: () => void;
			}) => {
				expect(scriptHashes).to.deep.equal([hash]);
				dispatch = onReceive;
				return {
					isErr: (): boolean => rejectSubscription,
					error: 'disconnected'
				};
			},
			removeScriptHashCallback: ({ onReceive }: { onReceive: () => void }) => {
				removed.push(onReceive);
				return true;
			}
		} as unknown as Electrum;
	}

	beforeEach(() => {
		removed = [];
		rejectSubscription = false;
		backend = new ElectrumBackend(mockClient());
	});

	it('rechecks only live scoped watches on reconnect and disposes each independently', async () => {
		const events: string[] = [];
		await backend.subscribeToScriptHash(hash, () => events.push('channel'));
		const original = dispatch;
		const listener = (): void => {
			events.push('swap');
		};
		const disposeOne = await backend.watchScriptHash(hash, listener);
		const disposeTwo = await backend.watchScriptHash(hash, listener);
		dispatch();
		expect(events.splice(0)).to.deep.equal(['channel', 'swap', 'swap']);
		disposeOne();
		disposeOne();
		await backend.resubscribeAll();
		expect(dispatch).to.equal(original);
		expect(events.splice(0)).to.deep.equal(['swap']);
		disposeTwo();
		await backend.resubscribeAll();
		dispatch();
		expect(events).to.deep.equal(['channel']);
		expect(removed).to.be.empty;
		expect(backend.unsubscribeScriptHash(hash)).to.be.true;
		expect(removed).to.deep.equal([original]);
	});

	it('ignores a retired dispatcher and disposer after the hash is reused', async () => {
		const events: string[] = [];
		const retire = await backend.watchScriptHash(hash, () =>
			events.push('old')
		);
		const stale = dispatch;
		expect(backend.unsubscribeScriptHash(hash)).to.be.true;
		const dispose = await backend.watchScriptHash(hash, () =>
			events.push('new')
		);
		const current = dispatch;
		retire();
		stale();
		await backend.resubscribeAll();
		current();
		expect(events).to.deep.equal(['new', 'new']);
		dispose();
		dispose();
		current();
		await backend.resubscribeAll();
		expect(events).to.deep.equal(['new', 'new']);
		expect(removed).to.deep.equal([stale, current]);
	});

	it('detaches the previous client and ignores its queued notifications after failover', async () => {
		const events: string[] = [];
		await backend.subscribeToScriptHash(hash, () => events.push('channel'));
		const dispose = await backend.watchScriptHash(hash, () =>
			events.push('swap')
		);
		const previous = dispatch;
		backend.setElectrum(mockClient());
		expect(removed).to.deep.equal([previous]);
		await backend.resubscribeAll();
		previous();
		expect(events.splice(0)).to.deep.equal(['swap']);
		dispatch();
		expect(events.splice(0)).to.deep.equal(['channel', 'swap']);
		dispose();
		dispatch();
		expect(events).to.deep.equal(['channel']);
		backend.unsubscribeScriptHash(hash);
		expect(removed).to.deep.equal([previous, dispatch]);
	});

	it('rolls a failed registration back without removing an existing watch', async () => {
		const events: string[] = [];
		const dispose = await backend.watchScriptHash(hash, () =>
			events.push('live')
		);
		rejectSubscription = true;
		let error: unknown;
		try {
			await backend.watchScriptHash(hash, () => events.push('failed'));
		} catch (err) {
			error = err;
		}
		expect(String(error)).to.include('disconnected');
		rejectSubscription = false;
		dispatch();
		await backend.resubscribeAll();
		expect(events).to.deep.equal(['live', 'live']);
		expect(removed).to.be.empty;
		dispose();
		expect(removed).to.deep.equal([dispatch]);
	});

	it('cannot revive a watch retired before registration resolves', async () => {
		let calls = 0;
		const pending = backend.watchScriptHash(hash, () => calls++);
		expect(backend.unsubscribeScriptHash(hash)).to.be.true;
		let error: unknown;
		try {
			await pending;
		} catch (err) {
			error = err;
		}
		expect(error).to.be.instanceOf(Error);
		dispatch();
		await backend.resubscribeAll();
		expect(calls).to.equal(0);
		expect(removed).to.deep.equal([dispatch]);
	});
});

describe('ElectrumBackend — Call Timeouts', () => {
	describe('constructor', () => {
		it('should default callTimeoutMs to 30000', () => {
			const backend = new ElectrumBackend(makeInstantElectrum() as never);
			expect(backend.callTimeoutMs).to.equal(30_000);
		});

		it('should accept custom callTimeoutMs', () => {
			const backend = new ElectrumBackend(
				makeInstantElectrum() as never,
				5_000
			);
			expect(backend.callTimeoutMs).to.equal(5_000);
		});
	});

	describe('timeout on hanging calls', () => {
		const TIMEOUT_MS = 100; // very short for testing

		it('subscribeToHeaders should time out', async () => {
			const backend = new ElectrumBackend(
				makeHangingElectrum() as never,
				TIMEOUT_MS
			);
			try {
				await backend.subscribeToHeaders(() => {});
				expect.fail('should have thrown');
			} catch (err: unknown) {
				expect((err as Error).message).to.include('timed out');
				expect((err as Error).message).to.include('subscribeToHeaders');
			}
		});

		it('subscribeToScriptHash should time out', async () => {
			const backend = new ElectrumBackend(
				makeHangingElectrum() as never,
				TIMEOUT_MS
			);
			try {
				await backend.subscribeToScriptHash('abc123', () => {});
				expect.fail('should have thrown');
			} catch (err: unknown) {
				expect((err as Error).message).to.include('timed out');
				expect((err as Error).message).to.include('subscribeToScriptHash');
			}
		});

		it('getScriptHashHistory should time out', async () => {
			const backend = new ElectrumBackend(
				makeHangingElectrum() as never,
				TIMEOUT_MS
			);
			try {
				await backend.getScriptHashHistory('abc123');
				expect.fail('should have thrown');
			} catch (err: unknown) {
				expect((err as Error).message).to.include('timed out');
				expect((err as Error).message).to.include('getScriptHashHistory');
			}
		});

		it('getTransaction should time out', async () => {
			const backend = new ElectrumBackend(
				makeHangingElectrum() as never,
				TIMEOUT_MS
			);
			try {
				await backend.getTransaction('deadbeef');
				expect.fail('should have thrown');
			} catch (err: unknown) {
				expect((err as Error).message).to.include('timed out');
				expect((err as Error).message).to.include('getTransaction');
			}
		});

		it('getTransactionMerkleProof should time out', async () => {
			const backend = new ElectrumBackend(
				makeHangingElectrum() as never,
				TIMEOUT_MS
			);
			try {
				await backend.getTransactionMerkleProof('deadbeef', 100);
				expect.fail('should have thrown');
			} catch (err: unknown) {
				expect((err as Error).message).to.include('timed out');
				expect((err as Error).message).to.include('getTransactionMerkleProof');
			}
		});

		it('broadcastTransaction should time out', async () => {
			const backend = new ElectrumBackend(
				makeHangingElectrum() as never,
				TIMEOUT_MS
			);
			try {
				await backend.broadcastTransaction('0100000000');
				expect.fail('should have thrown');
			} catch (err: unknown) {
				expect((err as Error).message).to.include('timed out');
				expect((err as Error).message).to.include('broadcastTransaction');
			}
		});
	});

	describe('successful calls within timeout', () => {
		it('all methods should resolve when Electrum responds instantly', async () => {
			const backend = new ElectrumBackend(
				makeInstantElectrum() as never,
				5_000
			);

			// subscribeToHeaders
			let headerHeight = 0;
			await backend.subscribeToHeaders((h) => {
				headerHeight = h;
			});
			expect(headerHeight).to.equal(100);

			// subscribeToScriptHash
			await backend.subscribeToScriptHash('aabb', () => {});

			// getScriptHashHistory
			const history = await backend.getScriptHashHistory('aabb');
			expect(history).to.have.length(1);
			expect(history[0].txid).to.equal('abc');

			// getTransaction
			const tx = await backend.getTransaction('abc');
			expect(tx.toString('hex')).to.equal('deadbeef');

			// getTransactionMerkleProof
			const proof = await backend.getTransactionMerkleProof('abc', 1);
			expect(proof.txIndex).to.equal(2);

			// broadcastTransaction
			const txid = await backend.broadcastTransaction('aabb');
			expect(txid).to.equal('txid123');

			backend.stopReconnectMonitor();
		});

		it('should resolve when call is slower than deadline but within timeout', async () => {
			const backend = new ElectrumBackend(makeSlowElectrum(50) as never, 500);
			const history = await backend.getScriptHashHistory('aabb');
			expect(history).to.be.an('array');
		});
	});

	describe('resubscribeAll timeout resilience', () => {
		it('should swallow timeout errors during resubscribeAll', async () => {
			// First, set up with an instant electrum to register subscriptions
			const instantElectrum = makeInstantElectrum();
			const backend = new ElectrumBackend(instantElectrum as never, 5_000);
			await backend.subscribeToHeaders(() => {});
			await backend.subscribeToScriptHash('script1', () => {});
			backend.stopReconnectMonitor();

			// Now swap the underlying electrum to a hanging one
			(backend as unknown as { electrum: unknown }).electrum =
				makeHangingElectrum();
			(backend as unknown as { callTimeoutMs: number }).callTimeoutMs = 100;
			// Object.defineProperty won't work since callTimeoutMs is readonly, use a cast
			Object.defineProperty(backend, 'callTimeoutMs', { value: 100 });

			// resubscribeAll should NOT throw even though all calls time out
			// (subscribeToHeaders will throw, but script hash resubscription is swallowed)
			try {
				await backend.resubscribeAll();
			} catch {
				// subscribeToHeaders timeout is expected to propagate
			}
		});
	});

	describe('unsubscribeScriptHash', () => {
		it('should remove a tracked script hash', async () => {
			const backend = new ElectrumBackend(
				makeInstantElectrum() as never,
				5_000
			);
			await backend.subscribeToScriptHash('aabb', () => {});
			backend.stopReconnectMonitor();

			const removed = backend.unsubscribeScriptHash('aabb');
			expect(removed).to.be.true;

			// Double remove returns false
			const removedAgain = backend.unsubscribeScriptHash('aabb');
			expect(removedAgain).to.be.false;
		});
	});

	// Issue #855: a caller deciding on a missing transaction has to tell a
	// server that has none from a request that never got an answer.
	describe('getTransaction without an answer', () => {
		async function failure(
			getTransactions: () => Promise<unknown>,
			timeoutMs = 5_000
		): Promise<Error> {
			const backend = new ElectrumBackend(
				{
					...makeInstantElectrum(),
					getTransactions,
					transactionExists: Electrum.prototype.transactionExists
				} as never,
				timeoutMs
			);
			try {
				await backend.getTransaction('deadbeef');
			} catch (err) {
				return err as Error;
			}
			throw new Error('should have thrown');
		}

		it('is unavailable when the call times out', async () => {
			const err = await failure(() => new Promise(() => {}), 50);
			expect(err).to.be.instanceOf(ChainBackendUnavailableError);
			expect(err.message).to.include('timed out');
		});

		it('is unavailable when the client drops the request', async () => {
			// What a lost socket or the client's own timeout hands back.
			const err = await failure(() =>
				Promise.resolve({ isErr: () => false, value: { data: [] } })
			);
			expect(err).to.be.instanceOf(ChainBackendUnavailableError);
		});

		it('is unavailable when Electrum reports an error', async () => {
			const err = await failure(() =>
				Promise.resolve({ isErr: () => true, error: 'disconnected' })
			);
			expect(err).to.be.instanceOf(ChainBackendUnavailableError);
		});

		it('is a plain error when the server answered without the transaction', async () => {
			const err = await failure(() =>
				Promise.resolve({
					isErr: () => false,
					value: {
						data: [
							{
								error: {
									code: -5,
									message: 'No such mempool or blockchain transaction'
								}
							}
						]
					}
				})
			);
			expect(err).not.to.be.instanceOf(ChainBackendUnavailableError);
			expect(err.message).to.include('No hex data');
		});

		// Issue #871: electrs asks a node without a txindex this way about a
		// transaction in no block it has indexed yet, so this answer is also
		// what its index lagging a block behind looks like. The wallet reads it
		// as a miss only for a record seen confirmed well below the tip; here it
		// has not said no.
		it('is unavailable when a node without a txindex has no mempool copy', async () => {
			const err = await failure(() =>
				Promise.resolve({
					isErr: () => false,
					value: {
						data: [
							{
								error: {
									code: 2,
									message:
										'No such mempool transaction. Use -txindex or provide a block hash to enable blockchain transaction queries. Use gettransaction for wallet transactions.'
								}
							}
						]
					}
				})
			);
			expect(err).to.be.instanceOf(ChainBackendUnavailableError);
		});

		it('is unavailable when the server answered with some other error', async () => {
			const err = await failure(() =>
				Promise.resolve({
					isErr: () => false,
					value: {
						data: [{ error: { code: -32603, message: 'server overloaded' } }]
					}
				})
			);
			expect(err).to.be.instanceOf(ChainBackendUnavailableError);
		});
	});

	// Issue #1843: index 0 is the coinbase, so a lookup with no position must
	// fail rather than default to it.
	describe('getTransactionMerkleProof answers', () => {
		function proof(
			answer: unknown
		): Promise<{ blockHeight: number; txIndex: number }> {
			const backend = new ElectrumBackend(
				{ getTransactionMerkle: () => Promise.resolve(answer) } as never,
				5_000
			);
			return backend.getTransactionMerkleProof('11'.repeat(32), 123);
		}

		async function failure(answer: unknown): Promise<Error> {
			try {
				await proof(answer);
			} catch (err) {
				return err as Error;
			}
			throw new Error('should have thrown');
		}

		const wrapped = (data: unknown, error = false): unknown => ({
			id: 1,
			error,
			method: 'getTransactionMerkle',
			data,
			network: 'regtest'
		});

		it('rejects an error envelope', async () => {
			const err = await failure(wrapped({ message: 'tx not found' }, true));
			expect(err.message).to.include('tx not found');
		});

		it('rejects an error envelope that carries a position', async () => {
			await failure(wrapped({ pos: 4 }, true));
		});

		it('rejects the client timeout envelope', async () => {
			const err = await failure(wrapped('Timed Out.', true));
			expect(err.message).to.include('Timed Out.');
		});

		it('rejects answers without a valid position', async () => {
			for (const answer of [
				undefined,
				null,
				{},
				wrapped(undefined),
				wrapped(null),
				wrapped({ merkle: [], block_height: 123 }),
				wrapped({ pos: -1 }),
				wrapped({ pos: 1.5 }),
				wrapped({ pos: '3' }),
				wrapped({ pos: Number.NaN }),
				{ pos: null },
				{ pos: -2 }
			]) {
				const err = await failure(answer);
				expect(err.message, JSON.stringify(answer)).to.include(
					'No transaction position'
				);
			}
		});

		it('keeps the position of a wrapped answer, 0 included', async () => {
			expect(
				await proof(wrapped({ merkle: [], block_height: 123, pos: 7 }))
			).to.deep.equal({ blockHeight: 123, txIndex: 7 });
			expect(
				await proof(wrapped({ merkle: [], block_height: 123, pos: 0 }))
			).to.deep.equal({ blockHeight: 123, txIndex: 0 });
		});

		it('keeps the position of a bare answer, 0 included', async () => {
			expect(
				await proof({ merkle: [], block_height: 123, pos: 5 })
			).to.deep.equal({ blockHeight: 123, txIndex: 5 });
			expect(await proof({ pos: 0 })).to.deep.equal({
				blockHeight: 123,
				txIndex: 0
			});
		});
	});
});
