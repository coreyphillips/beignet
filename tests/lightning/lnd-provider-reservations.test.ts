import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	IAgreement,
	outpoint,
	providerAgreements,
	providerStore,
	providerTerms,
	reserveProvider,
	reviewProvider
} from '../../scripts/regtest-live/lnd-provider';

const coin = (n: string): IAgreement['payer'] => ({
	txid: n.repeat(64),
	vout: 0,
	scriptPubKey: '0014' + n.repeat(40)
});
const original: IAgreement = {
	terms: providerTerms,
	requestId: '1'.repeat(64),
	provider: '02' + '3'.repeat(64),
	recipient: '03' + '4'.repeat(64),
	payer: coin('5'),
	contribution: coin('6')
};
const other = {
	...original,
	requestId: '2'.repeat(64),
	payer: coin('7'),
	contribution: coin('8')
};
const requestKey = 'lnd-regtest-provider:request:' + original.requestId;
const noRpc = async (): Promise<never> => assert.fail('Unexpected wallet call');

describe('Stock LND provider reservations', () => {
	let dir: string;
	let file: string;
	let db: ReturnType<typeof providerStore>;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), 'beignet-provider-'));
		file = join(dir, 'wallet.sqlite');
		db = providerStore(file, true);
	});
	afterEach(() => {
		db.close();
		rmSync(dir, { recursive: true, force: true });
	});

	it('refuses missing or replaced databases and accidental reprovisioning', () => {
		const absent = join(dir, 'absent.sqlite');
		assert.throws(() => providerStore(absent, false), /ENOENT/);
		assert(!existsSync(absent));
		assert.throws(() => providerStore(file, true), /EEXIST/);
		assert.equal(statSync(file).mode & 0o777, 0o600);
		db.saveWalletData('lnd-regtest-provider:version', 'unknown');
		assert.throws(
			() => providerStore(file, false),
			/Unknown provider database/
		);
	});

	it('keeps both input claims across independent connections without blocking another pair', () => {
		const second = providerStore(file, false);
		try {
			reserveProvider(db, original);
			for (const duplicate of [
				{ ...other, requestId: original.requestId },
				{ ...other, payer: original.payer },
				{ ...other, contribution: original.contribution },
				{ ...other, payer: original.contribution }
			])
				assert.throws(
					() => reserveProvider(second, duplicate),
					/already reserved/
				);
			reserveProvider(second, other);
			assert.deepEqual(providerAgreements(db), [original, other]);
		} finally {
			second.close();
		}
	});

	it('rolls back an interrupted batch with no orphan request, index or coin', () => {
		const write = db.saveWalletData.bind(db);
		db.saveWalletData = (key, value): void => {
			if (key.endsWith(outpoint(original.contribution)))
				throw new Error('write failed');
			write(key, value);
		};
		assert.throws(() => reserveProvider(db, original), /write failed/);
		db.saveWalletData = write;
		assert.deepEqual(providerAgreements(db), []);
		reserveProvider(db, original);
	});

	it('stops a stale writer and refuses a changed or incomplete record', async () => {
		const advance = reserveProvider(db, original);
		assert.throws(
			() => advance({ agreement: original, stage: 'signing' }),
			/transition/
		);
		const raw = db.loadWalletData(requestKey);
		assert(raw);
		db.saveWalletData(
			requestKey,
			JSON.stringify({ agreement: original, stage: 'signing' })
		);
		assert.throws(
			() => advance({ agreement: original, stage: 'negotiating' }),
			/Stale/
		);
		assert.deepEqual(await reviewProvider(db, original, noRpc), {
			stage: 'signing'
		});
		await assert.rejects(
			reviewProvider(db, { ...original, recipient: other.provider }, noRpc)
		);
		db.saveWalletData(
			requestKey,
			JSON.stringify({ agreement: original, stage: 'signed' })
		);
		await assert.rejects(
			reviewProvider(db, original, noRpc),
			/Incomplete signed provider record/
		);
		db.saveWalletData(requestKey, raw);
		assert.deepEqual(await reviewProvider(db, original, noRpc), {
			stage: 'reserved'
		});
		assert.throws(() => reserveProvider(db, original), /already reserved/);
	});

	it('rechecks the index after the wallet replies during signed recovery', async () => {
		reserveProvider(db, original);
		db.saveWalletData(
			requestKey,
			JSON.stringify({
				agreement: original,
				stage: 'signed',
				fundingHex: '00',
				providerSignedHex: '01'
			})
		);
		const second = providerStore(file, false);
		try {
			await assert.rejects(
				reviewProvider(
					db,
					original,
					async <T>(method: string, txid: string): Promise<T> => {
						if (method === 'getblockchaininfo')
							return { chain: 'regtest', bestblockhash: 'tip' } as T;
						if (method === 'listlockunspent')
							return [original.contribution] as T;
						assert.equal(method, 'gettxout');
						const payer = txid === original.payer.txid;
						if (!payer)
							second.saveWalletData('lnd-regtest-provider:requests', '[]');
						return {
							bestblock: 'tip',
							confirmations: 1,
							value: payer ? 0.00101 : 0.0005,
							scriptPubKey: {
								hex: (payer ? original.payer : original.contribution)
									.scriptPubKey
							}
						} as T;
					}
				),
				/Unindexed provider request/
			);
		} finally {
			second.close();
		}
	});

	it('blocks a live writer if the index disappears after reservation', () => {
		const advance = reserveProvider(db, original);
		db.saveWalletData('lnd-regtest-provider:requests', '[]');
		assert.throws(
			() => advance({ agreement: original, stage: 'negotiating' }),
			/Unindexed/
		);
		assert.equal(JSON.parse(db.loadWalletData(requestKey)!).stage, 'reserved');
	});

	it('rejects a stale contribution, changed fee or aliased input before reserving', () => {
		for (const bad of [
			{ ...original, payer: original.contribution },
			{ ...original, terms: { ...providerTerms, feeSat: 2000 } },
			{
				...original,
				contribution: { ...original.contribution, txid: 'INVALID' }
			}
		])
			assert.throws(() => reserveProvider(db, bad as IAgreement));
		assert.deepEqual(providerAgreements(db), []);
	});

	for (const key of [
		requestKey,
		'lnd-regtest-provider:requests',
		'lnd-regtest-provider:coin:' + outpoint(original.contribution)
	]) {
		it(
			'blocks new opens when a reserved row is lost: ' + key.split(':')[1],
			async () => {
				reserveProvider(db, original);
				db.saveWalletData(key, '');
				await assert.rejects(reviewProvider(db, original, noRpc), /Missing/);
				assert.throws(() => reserveProvider(db, other), /Missing/);
			}
		);
	}
});
