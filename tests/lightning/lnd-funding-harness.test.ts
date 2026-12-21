import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteStorage } from '../../src/lightning/storage/sqlite-storage';
import {
	regtestOptions,
	checkOwnerMethod,
	runExternalFundingRegtest
} from '../../scripts/regtest-live/external-funding-lnd';

describe('Disposable LND opening harness', () => {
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
