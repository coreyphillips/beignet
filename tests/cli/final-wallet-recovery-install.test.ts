/** The node can resume a peer restore and never starts on a half installed pair. */
import { expect } from 'chai';
import fs from 'fs';
import path from 'path';
import { generateMnemonic, mnemonicToSeedSync } from 'bip39';
import {
	BeignetNode,
	type BeignetNodeOptions
} from '../../src/cli/beignet-node';
import { deriveBackupMacKey } from '../../src/cli/backup-mac';
import { finalWalletBinding } from '../../src/cli/final-wallet-init';
import { restoreDbFile } from '../../src/cli/restore';
import { SIGNER_SUFFIX } from '../../src/lightning/storage/final-opening-authority';
import { SqliteStorage } from '../../src/lightning/storage/sqlite-storage';
import { scratch, type Scratch } from '../lightning/helpers/channel-type-pairs';
import { conversionInit } from '../lightning/helpers/conversion-managers';
import { fixtureRecord } from '../lightning/helpers/final-network';
import { openOrdinary } from '../lightning/helpers/existing-wallet';

describe('Installing a backup of an upgraded wallet', function () {
	this.timeout(120000);
	let s: Scratch;
	before(() => {
		conversionInit();
	});
	beforeEach(() => {
		s = scratch('install-pair-');
	});
	afterEach(() => s.release());

	const opts = (
		mnemonic: string,
		dataDir: string
	): BeignetNodeOptions & { dataDir: string } => ({
		mnemonic,
		dataDir,
		network: 'regtest' as const,
		upgradeWallet: true,
		recoveryMode: 'peer-storage' as const,
		logLevel: 'silent' as const,
		electrumHost: '127.0.0.1',
		electrumPort: 65529,
		electrumTls: false,
		autoBootstrap: false,
		autoReconnect: false,
		rapidGossipSync: false,
		autoGossipSync: false
	});

	it('applies a peer capsule on the fresh upgraded node and resumes without a restart', async () => {
		const words = generateMnemonic();
		const a = await BeignetNode.create(opts(words, s.dir()));
		const invoice = a.createInvoice(1234, 'from the first wallet');
		const blob = (
			a.getNode() as unknown as { ourPeerStorageBlob: Buffer | null }
		).ourPeerStorageBlob;
		await a.destroy();
		expect(blob).to.be.instanceOf(Buffer);
		const target = opts(words, s.dir());
		const b = await BeignetNode.create(target);
		try {
			b.getNode().emit('peer_storage:retrieved', '02' + '12'.repeat(32), blob!);
			const result = await b.restoreFromCapsules({ resume: true });
			expect(result.tier).to.equal(2);
			expect(result.restartRequired).to.equal(false);
			expect(b.getNode().getInvoice(invoice.paymentHash)).to.not.equal(null);
			b.createInvoice(2100, 'after resuming');
		} finally {
			await b.destroy();
		}
		const restarted = await BeignetNode.create({
			...target,
			upgradeWallet: false
		});
		try {
			expect(restarted.getRecoverySurfaceStatus().mode).to.equal(
				'peer-storage'
			);
			expect(
				restarted.getNode().getInvoice(invoice.paymentHash)?.description
			).to.equal('from the first wallet');
		} finally {
			await restarted.destroy();
		}
	});

	it('finishes a peer capsule install on either side of the two renames, even with upgradeWallet still on', async () => {
		const words = generateMnemonic();
		const binding = finalWalletBinding(words, 6, fixtureRecord());
		for (const step of [0, 1, 2]) {
			const target = opts(words, s.dir());
			const dbPath = path.join(target.dataDir, 'regtest.db');
			const staged = dbPath + '.capsule-restore';
			const keep = dbPath + '.pre-capsule-restore-test';
			const marker = path.join(target.dataDir, 'regtest.capsule-restore.json');
			const stage = openOrdinary(staged, binding.encryptionKey);
			stage.saveWalletData('restored', 'yes');
			stage.close();
			if (step === 0) await (await BeignetNode.create(target)).destroy();
			if (step === 2) fs.renameSync(staged, dbPath);
			fs.writeFileSync(
				marker,
				JSON.stringify({
					version: 1,
					staged: path.basename(staged),
					keep: path.basename(keep),
					tier: 2,
					finalGeneration: 6,
					head: { writerEpoch: '1', latestSequence: '1' }
				})
			);
			const node = await BeignetNode.create(target);
			try {
				expect(node.getStorage().loadWalletData('restored')).to.equal('yes');
			} finally {
				await node.destroy();
			}
			expect(fs.existsSync(marker)).to.equal(false);
			expect(
				SqliteStorage.walletGeneration(dbPath, binding.encryptionKey)
			).to.equal(6);
		}
	});

	it('keeps pre-restore copies and blocks startup after a failed second rename until the restore is repeated', async () => {
		const words = generateMnemonic();
		const settings = opts(words, s.dir());
		const backup = path.join(s.dir(), 'pair.db');
		const db = path.join(settings.dataDir, 'regtest.db');
		const node = await BeignetNode.create(settings);
		try {
			await node.backupPair(backup);
		} finally {
			await node.destroy();
		}
		const options = {
			binding: finalWalletBinding(words, 6, fixtureRecord()),
			macKey: deriveBackupMacKey(mnemonicToSeedSync(words)),
			now: 99
		};
		const oldNodeFs = require('fs') as typeof fs;
		const rename = oldNodeFs.renameSync;
		oldNodeFs.renameSync = (from, to): void => {
			if (to === db) throw new Error('interrupted rename');
			rename(from, to);
		};
		try {
			const error = await restoreDbFile(backup, db, options).catch(
				(e: Error) => e
			);
			expect(error).to.be.instanceOf(Error);
		} finally {
			oldNodeFs.renameSync = rename;
		}
		for (const suffix of ['', SIGNER_SUFFIX])
			expect(fs.existsSync(db + '.pre-restore-99' + suffix)).to.equal(true);
		const blocked = await BeignetNode.create({
			...settings,
			upgradeWallet: false
		}).then(
			async (current) => {
				await current.destroy();
				return undefined;
			},
			(err: Error) => err
		);
		expect(blocked?.message).to.include('restore db');
		await restoreDbFile(backup, db, { ...options, now: 100 });
		const after = await BeignetNode.create(settings);
		await after.destroy();
	});
});
