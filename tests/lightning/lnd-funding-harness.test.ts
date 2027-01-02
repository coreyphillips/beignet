import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import https from 'node:https';
import { setTimeout as sleep } from 'node:timers/promises';
import { LndRestClient } from './interop/lnd-client';
import { providerEvent } from '../../scripts/regtest-live/lnd-provider';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteStorage } from '../../src/lightning/storage/sqlite-storage';
import {
	regtestOptions,
	checkOwnerMethod,
	runExternalFundingRegtest,
	waitFor
} from '../../scripts/regtest-live/external-funding-lnd';

describe('Disposable LND opening harness', () => {
	it('cancels event waits when opening throws or funding returns null', async () => {
		const manager = new EventEmitter();
		const errors: unknown[] = [];
		const collect = (error: unknown): void => {
			errors.push(error);
		};
		process.on('unhandledRejection', collect);
		try {
			await assert.rejects(
				providerEvent(
					manager,
					'channel:accepted',
					() => {
						throw new Error('Peer disconnected');
					},
					10
				),
				/Peer disconnected/
			);
			await assert.rejects(
				providerEvent(manager, 'funding:authorized', () => null, 10),
				/could not send/
			);
			assert.deepEqual(manager.eventNames(), []);
			await sleep(30);
			assert.deepEqual(errors, []);
		} finally {
			process.off('unhandledRejection', collect);
		}
	});
	it('captures a synchronous event and removes an expired listener', async () => {
		const manager = new EventEmitter();
		const result = await providerEvent(manager, 'channel:accepted', () => {
			manager.emit('channel:accepted', 'reply');
			return 'sent';
		});
		assert.deepEqual(result, ['sent', 'reply']);
		await assert.rejects(
			providerEvent(manager, 'funding:authorized', () => true, 10),
			/Timed out waiting for funding:authorized/
		);
		assert.deepEqual(manager.eventNames(), []);
	});
	it('rejects partial LND replies and aborts a stalled read at the polling deadline', async () => {
		const client = new LndRestClient('127.0.0.1', 0, '');
		const original = https.request;
		let reply: string;
		let aborted = false;
		const request = (
			options: https.RequestOptions,
			receive: (response: EventEmitter) => void
		): EventEmitter => {
			const req = new EventEmitter();
			options.signal?.addEventListener(
				'abort',
				() => {
					aborted = true;
					req.emit('error', new Error('Request aborted'));
				},
				{ once: true }
			);
			return Object.assign(req, {
				end(): void {
					const response = new EventEmitter();
					receive(response);
					response.emit('data', '{');
					if (reply === 'error')
						response.emit('error', new Error('Read failed'));
					else if (reply !== 'stall') response.emit(reply);
				}
			});
		};
		try {
			https.request = request as unknown as typeof https.request;
			for (reply of ['aborted', 'close', 'error']) {
				await assert.rejects(
					waitFor('LND sync', (signal) => client.getInfo(signal), 200),
					/Incomplete LND response|Read failed/
				);
			}
			assert(!aborted);
			reply = 'stall';
			await assert.rejects(
				waitFor('active channel', (signal) => client.listChannels(signal), 20),
				/Timed out waiting for active channel/
			);
			assert(aborted);
		} finally {
			https.request = original;
		}
	});
	it('rejects ambiguous, misspelled or incomplete options before starting nodes', () => {
		for (const args of [
			[],
			['--run', '--confirm-at-dedline'],
			['--run', '--run'],
			['--run', '--recover-offline', '--before-expiry'],
			['--run', '--provider-crash'],
			['--run', '--provider-crash', 'toString'],
			['--run', '--provider-crash', 'reserved', '--conflict-payer']
		])
			assert.throws(() => regtestOptions(args));
		assert.deepEqual(regtestOptions(['--run']), {});
		assert.equal(
			regtestOptions(['--run', '--sixth-at-deadline']).deadline,
			'sixth'
		);
		assert.equal(
			regtestOptions(['--run', '--provider-crash', 'after-sign']).providerCrash
				?.stop,
			'after-sign'
		);
	});
	it('keeps interactive funding separate from offline and competing cases', async () => {
		const unexpected = async (): Promise<never> =>
			assert.fail('Unexpected action');
		const interactive = {
			beforeMining: unexpected,
			beforePayment: unexpected,
			paid: (): never => assert.fail('Unexpected receipt')
		};
		for (const options of [
			{ interactive },
			{ interactive, selfFund: unexpected, recoverOffline: true },
			{
				interactive,
				selfFund: unexpected,
				competingOpening: true,
				recoverOffline: true,
				expectUnpublished: true
			}
		])
			await assert.rejects(
				runExternalFundingRegtest(undefined, options),
				/one online owner session/
			);
	});
	it('limits wallet writes to funding and permits only the history fixture to fetch blocks', () => {
		for (const method of [
			'lockunspent',
			'signrawtransactionwithwallet',
			'sendrawtransaction'
		]) {
			checkOwnerMethod(method, false);
			assert.throws(() => checkOwnerMethod(method, true), /Unexpected payer/);
		}
		checkOwnerMethod('gettxout', true);
		checkOwnerMethod('getblockfrompeer', true, true);
		assert.throws(() => checkOwnerMethod('getblockfrompeer', true));
		assert.throws(() => checkOwnerMethod('generatetoaddress', false));
	});
	it('cleans up the temporary directory and signal listeners when provider setup fails', async () => {
		const before = process.env.TMPDIR;
		const dir = mkdtempSync(join(tmpdir(), 'beignet-setup-test-'));
		const open = SqliteStorage.prototype.open;
		const signals = ['SIGINT', 'SIGTERM'] as const;
		const listeners = signals.map((signal) => process.listeners(signal));
		try {
			process.env.TMPDIR = dir;
			SqliteStorage.prototype.open = (): never => {
				throw new Error('SQLite unavailable');
			};
			await assert.rejects(runExternalFundingRegtest(), /SQLite unavailable/);
			assert.deepEqual(readdirSync(dir), []);
			assert.deepEqual(
				signals.map((signal) => process.listeners(signal)),
				listeners
			);
		} finally {
			SqliteStorage.prototype.open = open;
			if (before === undefined) delete process.env.TMPDIR;
			else process.env.TMPDIR = before;
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
