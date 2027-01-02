/**
 * Live pair copy (`storage.backupPair`) while running (database first, then signer,
 * preserving origin binding without dropping SQLite locks) and reconstruction from
 * a replay-only `storage.backup()` file plus an intact signer.
 */
import { PaymentStatus } from '../../src/lightning/node/types';
import { expect } from 'chai';
import { otherProgram } from './helpers/wallet-files';
import fs from 'fs';
import path from 'path';
import { restoreDbFile } from '../../src/cli/restore';
import { generateMnemonic } from 'bip39';
import { finalWalletBinding } from '../../src/cli/final-wallet-init';
import {
	SIGNER_SUFFIX,
	FinalOpeningAuthority
} from '../../src/lightning/storage/final-opening-authority';
import type { FinalWalletError } from '../../src/lightning/storage/final-wallet-format';
import { SqliteStorage } from '../../src/lightning/storage/sqlite-storage';
import { scratch, type Scratch } from './helpers/channel-type-pairs';
import { conversionInit } from './helpers/conversion-managers';
import {
	type IExistingNodes,
	existingNodes,
	openOrdinary
} from './helpers/existing-wallet';
import { fixtureRecord } from './helpers/final-network';
import { wallet as gen1Wallet } from './helpers/final-opening';

async function paid(
	live: IExistingNodes,
	from: 0 | 1,
	sats: number
): Promise<void> {
	const payment = live.pay(from, sats);
	await live.pump();
	expect(payment.status(), 'payment from ' + from + ' of ' + sats).to.equal(
		PaymentStatus.COMPLETED
	);
}

function finalBalance(live: IExistingNodes): bigint {
	const [id] = live.wallets[0].store.openFinalChannelIds();
	return live.nodes[0].node.getChannel(Buffer.from(id, 'hex'))!
		.localBalanceMsat;
}

async function restore(
	backup: string,
	signerFile: string,
	destination: string,
	binding: ReturnType<typeof finalWalletBinding>
): Promise<void> {
	await restoreDbFile(backup, destination, {
		binding,
		signerFile,
		allowUnauthenticated: true,
		macKey: Buffer.alloc(32)
	});
}

async function refusalOf(
	operation: Promise<unknown>
): Promise<FinalWalletError> {
	try {
		await operation;
	} catch (e) {
		return e as FinalWalletError;
	}
	throw new Error('Expected restore refusal');
}

function codeOf(fn: () => unknown): string | undefined {
	try {
		fn();
	} catch (err) {
		return (err as FinalWalletError).code;
	}
	return undefined;
}

describe('Live pair backup and replay-only backup reconstruction', function () {
	this.timeout(240_000);
	let s: Scratch;
	before((): void => {
		conversionInit();
	});
	beforeEach((): void => {
		s = scratch('pair-backup-');
	});
	afterEach((): void => s.release());

	it('copies DB first then signer while running without dropping locks, and restores cleanly with onlyCopy', async () => {
		const live = await existingNodes(s);
		try {
			await paid(live, 0, 100_000);
			live.upgrade(0);
			live.upgrade(1);
			await live.meet();
			const finalId = await live.openFinal(600_000);
			await paid(live, 0, 350_000);
			const expectedFinal = finalBalance(live);

			const dest = path.join(s.dir(), 'pair-copy.db');
			const store = live.wallets[0].store;
			const result = await store.backupPair(dest);
			expect(result.dbPath).to.equal(dest);
			expect(result.signerPath).to.equal(dest + SIGNER_SUFFIX);
			expect(fs.existsSync(dest)).to.equal(true);
			expect(fs.existsSync(dest + SIGNER_SUFFIX)).to.equal(true);

			// Live exclusive SQLite locks on BOTH files must still be held (no Node fs open/close).
			for (const liveFile of [
				live.wallets[0].file,
				live.wallets[0].file + SIGNER_SUFFIX
			]) {
				expect(
					otherProgram('write', liveFile, live.wallets[0].mnemonic).said
				).to.equal('SQLITE_BUSY');
			}

			// Restoring the pair requires onlyCopy when a final channel is open.
			expect(
				codeOf(() =>
					SqliteStorage.openFinalWallet(dest, live.wallets[0].binding, {})
				)
			).to.equal('WALLET_MOVED');

			// With onlyCopy, starts cleanly, binds, proves on reconnect, and pays both ways.
			live.change(0, (wallet) => {
				wallet.file = dest;
				wallet.onlyCopy = true;
			});
			expect(live.wallets[0].store.signerAtStart).to.equal('bound');
			expect(live.wallets[0].store.openFinalChannelIds()).to.deep.equal([
				finalId
			]);
			await live.meet();
			expect(finalBalance(live)).to.deep.equal(expectedFinal);
			await paid(live, 1, 280_000);
			await paid(live, 0, 40_000);
			live.agree();
		} finally {
			live.close();
		}
	});

	it('replays signer-ahead records with zero data loss when payments occur between DB copy and signer copy', async () => {
		const live = await existingNodes(s);
		try {
			await paid(live, 0, 100_000);
			live.upgrade(0);
			live.upgrade(1);
			await live.meet();
			await live.openFinal(600_000);
			await paid(live, 0, 320_000);

			// Take a pair copy right here, then advance live with more payments in both directions.
			const earlierDest = path.join(s.dir(), 'earlier-pair.db');
			await live.wallets[0].store.backupPair(earlierDest);

			await paid(live, 1, 280_000);
			await paid(live, 0, 310_000);
			const newestBalances = finalBalance(live);

			// Take a newer pair copy and assemble a pair with earlier DB + newer signer
			// (the exact state produced when payments commit between DB backup and signer backup).
			const newerDest = path.join(s.dir(), 'newer-pair.db');
			await live.wallets[0].store.backupPair(newerDest);
			const aheadDir = s.dir();
			const aheadDb = path.join(aheadDir, 'ahead.db');
			fs.copyFileSync(earlierDest, aheadDb);
			fs.copyFileSync(newerDest + SIGNER_SUFFIX, aheadDb + SIGNER_SUFFIX);

			live.change(0, (wallet) => {
				wallet.file = aheadDb;
				wallet.onlyCopy = true;
			});
			expect(live.wallets[0].store.signerAtStart).to.equal('bound');
			await live.meet();
			expect(finalBalance(live)).to.deep.equal(newestBalances);
			await paid(live, 1, 250_000);
			await paid(live, 0, 330_000);
			live.agree();
		} finally {
			live.close();
		}
	});

	it('can replay the newer signer if an overwrite stops before the database rename', async () => {
		const live = await existingNodes(s);
		const mod = require('fs') as typeof fs;
		const rename = mod.renameSync;
		try {
			live.upgrade(0);
			live.upgrade(1);
			await live.meet();
			await live.openFinal(600_000);
			const dest = path.join(s.dir(), 'overwrite.db');
			const { store } = live.wallets[0];
			await store.backupPair(dest);
			await paid(live, 0, 450_000);
			const latest = finalBalance(live);
			mod.renameSync = (from, to): void => {
				if (to === dest) throw new Error('interrupted overwrite');
				rename(from, to);
			};
			const failure = await refusalOf(
				store.backupPair(dest, { overwrite: true })
			);
			expect(failure.message).to.equal('interrupted overwrite');
			mod.renameSync = rename;
			live.change(0, (w) => {
				w.file = dest;
				w.onlyCopy = true;
			});
			expect(finalBalance(live)).to.equal(latest);
		} finally {
			mod.renameSync = rename;
			live.close();
		}
	});
	it('retries if an opening lands between the database and signer copies', async () => {
		const live = await existingNodes(s);
		const backup = FinalOpeningAuthority.prototype.backup;
		try {
			live.upgrade(0);
			live.upgrade(1);
			await live.meet();
			const dest = path.join(s.dir(), 'racing.db');
			let id = '';
			let calls = 0;
			FinalOpeningAuthority.prototype.backup = async function (
				file
			): Promise<void> {
				if (++calls === 1) id = await live.openFinal(600_000);
				return backup.call(this, file);
			};
			await live.wallets[0].store.backupPair(dest);
			expect(calls).to.equal(2);
			live.change(0, (w) => {
				w.file = dest;
				w.onlyCopy = true;
			});
			expect(live.wallets[0].store.openFinalChannelIds()).to.deep.equal([id]);
		} finally {
			FinalOpeningAuthority.prototype.backup = backup;
			live.close();
		}
	});
	it('does not replace an original wallet, an unrelated backup or a file with live sidecars', async () => {
		const live = await existingNodes(s);
		try {
			live.upgrade(0);
			live.upgrade(1);
			const { file, store, binding } = live.wallets[0];
			const dest = path.join(s.dir(), 'occupied.db');
			openOrdinary(dest, binding.encryptionKey).close();
			SqliteStorage.upgradeToFinalWallet(dest, binding);
			const inode = fs.statSync(dest).ino;
			await refusalOf(store.backupPair(dest, { overwrite: true }));
			expect(fs.statSync(dest).ino).to.equal(inode);
			const other = path.join(s.dir(), 'other.db');
			await live.wallets[1].store.backupPair(other);
			await refusalOf(store.backupPair(other, { overwrite: true }));
			const sidecar = path.join(s.dir(), 'busy.db');
			fs.writeFileSync(sidecar + '-wal', 'untouched');
			await refusalOf(store.backupPair(sidecar, { overwrite: true }));
			expect(fs.readFileSync(sidecar + '-wal', 'utf8')).to.equal('untouched');
			const alias = path.join(s.dir(), 'linked.db');
			fs.linkSync(file, alias);
			await refusalOf(store.backupPair(alias, { overwrite: true }));
		} finally {
			live.close();
		}
	});
	it('supports overwrite on backupPair, refuses live paths and gen 1-5, and works on ordinary wallets', async () => {
		const live = await existingNodes(s);
		try {
			// Ordinary wallet: copies DB only, signerPath is null.
			const ordDest = path.join(s.dir(), 'ord-pair.db');
			const ordRes = await live.wallets[0].store.backupPair(ordDest);
			expect(ordRes).to.deep.equal({ dbPath: ordDest, signerPath: null });
			expect(fs.existsSync(ordDest)).to.equal(true);
			expect(fs.existsSync(ordDest + SIGNER_SUFFIX)).to.equal(false);

			await paid(live, 0, 100_000);
			live.upgrade(0);
			const dest = path.join(s.dir(), 'overwrite-pair.db');
			await live.wallets[0].store.backupPair(dest);
			const firstInode = fs.statSync(dest).ino;
			const firstSignerInode = fs.statSync(dest + SIGNER_SUFFIX).ino;

			// Without overwrite, existing destination is refused.
			let threw = false;
			try {
				await live.wallets[0].store.backupPair(dest);
			} catch {
				threw = true;
			}
			expect(threw).to.equal(true);

			// With overwrite: replaces with fresh files (new inodes).
			await live.wallets[0].store.backupPair(dest, { overwrite: true });
			expect(fs.statSync(dest).ino).to.not.equal(firstInode);
			expect(fs.statSync(dest + SIGNER_SUFFIX).ino).to.not.equal(
				firstSignerInode
			);

			// Refuses overwriting live DB or live signer.
			for (const bad of [
				live.wallets[0].file,
				live.wallets[0].file + SIGNER_SUFFIX
			]) {
				let refused = false;
				try {
					await live.wallets[0].store.backupPair(bad, { overwrite: true });
				} catch {
					refused = true;
				}
				expect(refused, bad).to.equal(true);
			}
		} finally {
			live.close();
		}

		// Refuses generation 1-5 wallets.
		const gen1File = path.join(s.dir(), 'gen1.db');
		const gen1 = SqliteStorage.createFinalWallet(gen1File, gen1Wallet);
		try {
			let refused = false;
			try {
				await gen1.backupPair(path.join(s.dir(), 'gen1-out.db'));
			} catch {
				refused = true;
			}
			expect(refused).to.equal(true);
		} finally {
			gen1.close();
		}
		expect(() =>
			SqliteStorage.openFinalWallet(gen1File, gen1Wallet, {
				acceptLostSigner: true
			})
		).to.throw('generation 6 wallet');
	});

	it('reconstructs a working wallet from an older replay-only backup() file plus an intact signer', async () => {
		const live = await existingNodes(s);
		try {
			await paid(live, 0, 100_000);
			live.upgrade(0);
			live.upgrade(1);
			await live.meet();
			const finalId = await live.openFinal(600_000);
			await paid(live, 0, 320_000);

			// Take a regular replay-only backup() BEFORE more payments happen.
			const oldBackup = path.join(s.dir(), 'week-old-backup.db');
			await live.wallets[0].store.backup(oldBackup);

			// Advance the channel with payments in both directions.
			await paid(live, 1, 280_000);
			await paid(live, 0, 310_000);
			const newestBalances = finalBalance(live);

			// Stop node 0, damage the live DB, keep the intact live signer.
			const liveFile = live.wallets[0].file;
			const liveSigner = liveFile + SIGNER_SUFFIX;
			const binding = live.wallets[0].binding;
			live.nodes[0].close();
			live.wallets[0].store.close();
			fs.writeFileSync(liveFile, 'corrupted-database-bytes');

			// Putting the replay-only backup directly beside the intact signer fails with SIGNER_MISSING.
			const directTest = path.join(s.dir(), 'direct.db');
			fs.copyFileSync(oldBackup, directTest);
			fs.copyFileSync(liveSigner, directTest + SIGNER_SUFFIX);
			expect(
				codeOf(() =>
					SqliteStorage.openFinalWallet(directTest, binding, { onlyCopy: true })
				)
			).to.equal('SIGNER_MISSING');

			// Reconstruct from oldBackup + intactSigner onto a target path (or in place).
			await restore(oldBackup, liveSigner, liveFile, binding);

			// Start with onlyCopy, verify newest balances replayed from signer, and pay both ways.
			live.wallets[0].onlyCopy = true;
			live.wallets[0].store = SqliteStorage.openFinalWallet(liveFile, binding, {
				onlyCopy: true
			});
			expect(live.wallets[0].store.signerAtStart).to.equal('bound');
			expect(live.wallets[0].store.openFinalChannelIds()).to.deep.equal([
				finalId
			]);
			// Re-attach node 0 via change helper so live.meet/pay work.
			live.change(0, (wallet) => {
				wallet.onlyCopy = false;
			});
			await live.meet();
			expect(finalBalance(live)).to.deep.equal(newestBalances);
			await paid(live, 1, 250_000);
			await paid(live, 0, 330_000);
			live.agree();
		} finally {
			live.close();
		}
	});

	it('refuses restore db for wrong identity, wrong lineage, older signer, or WALLET_OUTDATED', async () => {
		const live = await existingNodes(s);
		try {
			await paid(live, 0, 100_000);
			live.upgrade(0);
			live.upgrade(1);
			await live.meet();

			// Backup taken BEFORE final channel opens.
			const preOpenBackup = path.join(s.dir(), 'pre-open.db');
			await live.wallets[0].store.backup(preOpenBackup);

			const finalId = await live.openFinal(600_000);
			await paid(live, 0, 320_000);

			// Snapshot signer at state 1 (older signer).
			const state1Pair = path.join(s.dir(), 'state1.db');
			await live.wallets[0].store.backupPair(state1Pair);

			// Advance to state 2 and take backup().
			await paid(live, 1, 280_000);
			const state2Backup = path.join(s.dir(), 'state2.db');
			await live.wallets[0].store.backup(state2Backup);
			const state2Pair = path.join(s.dir(), 'state2-pair.db');
			await live.wallets[0].store.backupPair(state2Pair);

			const binding = live.wallets[0].binding;
			const intactSigner = state2Pair + SIGNER_SUFFIX;
			const olderSigner = state1Pair + SIGNER_SUFFIX;

			const otherFile = path.join(s.dir(), 'other.db');
			openOrdinary(otherFile, binding.encryptionKey).close();
			SqliteStorage.upgradeToFinalWallet(otherFile, binding);
			const destination = path.join(s.dir(), 'unchanged.db');
			const wrongBinding = finalWalletBinding(
				generateMnemonic(),
				6,
				fixtureRecord()
			);
			await refusalOf(
				restore(state2Backup, intactSigner, destination, wrongBinding)
			);
			expect(
				(
					await refusalOf(
						restore(
							state2Backup,
							otherFile + SIGNER_SUFFIX,
							destination,
							binding
						)
					)
				).code
			).to.equal('SIGNER_MISSING');
			expect(
				(
					await refusalOf(
						restore(state2Backup, olderSigner, destination, binding)
					)
				).code
			).to.equal('SIGNER_MISSING');
			const outdatedErr = await refusalOf(
				restore(preOpenBackup, intactSigner, destination, binding)
			);
			expect(fs.existsSync(destination)).to.equal(false);
			expect(outdatedErr?.code).to.equal('WALLET_OUTDATED');
			expect(outdatedErr?.channelIds).to.deep.equal([finalId]);
		} finally {
			live.close();
		}
	});
});
