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
import type { FinalFundingWitnessSigner } from '../../src/lightning/storage/final-opening-funding';
import type { FinalWalletError } from '../../src/lightning/storage/final-wallet-format';
import { SqliteStorage } from '../../src/lightning/storage/sqlite-storage';
import { scratch, type Scratch } from './helpers/channel-type-pairs';
import { conversionInit } from './helpers/conversion-managers';
import {
	type IExistingNodes,
	existingNodes,
	openOrdinary
} from './helpers/existing-wallet';
import { walletSigner } from './helpers/final-update-pair';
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

/** Pause the real opening exchange after the candidate was saved, before either signature arrived. */
async function pendingOpening(live: IExistingNodes): Promise<string> {
	live.upgrade(0);
	live.upgrade(1);
	await live.meet();
	const { store } = live.wallets[0];
	live.nodes[0].node.openChannelV2(live.nodes[1].node.getNodeId(), {
		fundingSatoshis: 600_000n,
		fundingFeeratePerkw: 1000,
		commitmentFeeratePerkw: 1000,
		finalTaproot: true
	});
	await live.pump(() => store.loadFinalOpenings().length > 0);
	const [{ channelId }] = store.loadFinalOpenings();
	expect(store.openFinalChannelIds()).to.deep.equal([]);
	expect(store.loadFinalLocalTxSignatures(channelId)).to.equal(null);
	return channelId;
}

/** The opener has both commitments. Its wallet has yet to release the inputs. */
async function beforeFunding(
	s: Scratch
): Promise<{ live: IExistingNodes; id: string; release: () => void }> {
	let release!: () => void;
	const wait = new Promise<void>((done) => {
		release = done;
	});
	const live: IExistingNodes = await existingNodes(s, {
		sides: [
			{
				provider: {
					resolveFinalOpeningInputs: async (
						candidate
					): Promise<FinalFundingWitnessSigner> => {
						if (live.wallets[0].store.loadFinalOpeningExit(candidate.channelId))
							await wait;
						return walletSigner(Buffer.alloc(32, 7), 0, []);
					}
				}
			}
		]
	});
	try {
		const id = await pendingOpening(live);
		await live.pump();
		const [a, b] = live.wallets.map((w) => w.store);
		expect(a.loadFinalOpeningExit(id)).to.not.equal(null);
		expect(a.loadFinalLocalTxSignatures(id)).to.equal(null);
		expect(b.loadFinalLocalTxSignatures(id)).to.not.equal(null);
		expect(b.loadFinalPeerTxSignatures(id)).to.equal(null);
		return { live, id, release };
	} catch (error) {
		release();
		live.close();
		throw error;
	}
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

	it('recovers the latest final channel balances when payments occur between DB copy and signer copy', async () => {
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
	for (const side of [0, 1] as const) {
		const delayed = side === 0 ? 'local' : 'peer';
		it(
			'retries a live copy when the ' +
				delayed +
				' funding signatures arrive after the exit was saved',
			async () => {
				const { live, id, release } = await beforeFunding(s);
				const backup = FinalOpeningAuthority.prototype.backup;
				try {
					const { store, binding } = live.wallets[side];
					const dest = path.join(s.dir(), 'during-funding.db');
					let calls = 0;
					FinalOpeningAuthority.prototype.backup = async function (
						file
					): Promise<void> {
						if (++calls === 1) {
							release();
							await live.pump();
							await live.mine(7);
						}
						return backup.call(this, file);
					};
					await store.backupPair(dest);
					expect(calls).to.equal(2);
					expect(
						codeOf(() =>
							SqliteStorage.openFinalWallet(dest, binding, {}).close()
						)
					).to.equal('WALLET_MOVED');
					const tx = store.loadFinalFundingTransaction(id);
					live.change(side, (w) => {
						w.file = dest;
						w.onlyCopy = true;
					});
					expect(live.wallets[side].store.openFinalChannelIds()).to.deep.equal([
						id
					]);
					expect(
						live.wallets[side].store.loadFinalFundingTransaction(id)
					).to.deep.equal(tx);
					await live.meet();
					await paid(live, 0, 450_000);
					live.agree();
				} finally {
					release();
					FinalOpeningAuthority.prototype.backup = backup;
					live.close();
				}
			}
		);

		it(
			'replays the ' +
				delayed +
				' funding signatures from the signer before the first payment and protects the channel',
			async () => {
				const { live, id, release } = await beforeFunding(s);
				try {
					const { store, binding } = live.wallets[side];
					const snapshot = path.join(s.dir(), 'before-funding.db');
					const target = path.join(s.dir(), 'latest.db');
					await store.backup(snapshot);
					release();
					await live.pump();
					await store.backupPair(target);
					const tx = store.loadFinalFundingTransaction(id);
					const local = store.loadFinalLocalTxSignatures(id);
					const peer = store.loadFinalPeerTxSignatures(id);
					expect(tx).not.to.equal(null);
					await restoreDbFile(snapshot, target, {
						binding,
						allowUnauthenticated: true,
						macKey: Buffer.alloc(32)
					});
					expect(
						codeOf(() => SqliteStorage.downgradeFinalWallet(target, binding))
					).to.equal('FINAL_CHANNEL_OPEN');
					expect(
						codeOf(() =>
							SqliteStorage.openFinalWallet(target, binding, {}).close()
						)
					).to.equal('WALLET_MOVED');
					live.change(side, (w) => {
						w.file = target;
						w.onlyCopy = true;
					});
					const recovered = live.wallets[side].store;
					expect(recovered.openFinalChannelIds()).to.deep.equal([id]);
					expect(recovered.loadFinalLocalTxSignatures(id)).to.deep.equal(local);
					expect(recovered.loadFinalPeerTxSignatures(id)).to.deep.equal(peer);
					expect(recovered.loadFinalFundingTransaction(id)).to.deep.equal(tx);
					await live.meet();
					await live.mine(7);
					await paid(live, 0, 450_000);
					live.agree();
				} finally {
					release();
					live.close();
				}
			}
		);
	}

	// A stop after recording the peer's signatures can precede the first
	// local input reservation. There is no enforceable-exit claim yet.
	for (const copying of [true, false]) {
		it(
			copying
				? 'retries a copy interrupted after peer funding alone'
				: 'refuses a restore missing the commitments needed for peer funding alone',
			async () => {
				const live = await existingNodes(s);
				const backup = FinalOpeningAuthority.prototype.backup;
				try {
					const id = await pendingOpening(live);
					const { store, binding } = live.wallets[0];
					store.finalOpeningTxSignatures = (): never => {
						throw new Error('Stopped before local funding');
					};
					const dest = path.join(s.dir(), 'peer-only.db');
					const early = path.join(s.dir(), 'early.db');
					let calls = 0;
					if (copying) {
						FinalOpeningAuthority.prototype.backup = async function (
							file
						): Promise<void> {
							if (++calls === 1) await live.pump();
							return backup.call(this, file);
						};
					} else {
						await store.backup(early);
						await live.pump();
					}
					await store.backupPair(dest);
					const peer = store.loadFinalPeerTxSignatures(id);
					expect(peer).not.to.equal(null);
					expect(store.loadFinalLocalTxSignatures(id)).to.equal(null);
					if (copying) expect(calls).to.equal(2);
					else {
						const files = [dest, dest + SIGNER_SUFFIX];
						const saved = files.map((file) => fs.readFileSync(file));
						const error = await refusalOf(
							restoreDbFile(early, dest, {
								binding,
								allowUnauthenticated: true,
								macKey: Buffer.alloc(32)
							})
						);
						expect(error.code).to.equal('WALLET_OUTDATED');
						expect(error.channelIds).to.deep.equal([id]);
						files.forEach((file, i) =>
							expect(fs.readFileSync(file).equals(saved[i])).to.equal(true)
						);
					}
					const restored = SqliteStorage.openFinalWallet(dest, binding, {});
					try {
						expect(restored.loadFinalPeerTxSignatures(id)).to.deep.equal(peer);
						expect(restored.openFinalChannelIds()).to.deep.equal([]);
					} finally {
						restored.close();
					}
				} finally {
					FinalOpeningAuthority.prototype.backup = backup;
					live.close();
				}
			}
		);
	}

	it('refuses a signer missing peer funding signatures before replacing either file', async () => {
		const { live, release } = await beforeFunding(s);
		try {
			const { store, binding } = live.wallets[1];
			const earlier = path.join(s.dir(), 'before-peer.db');
			await store.backupPair(earlier);
			release();
			await live.pump();
			const funded = path.join(s.dir(), 'after-peer.db');
			const target = path.join(s.dir(), 'current.db');
			await store.backup(funded);
			await store.backupPair(target);
			const files = [target, target + SIGNER_SUFFIX];
			const saved = files.map((file) => fs.readFileSync(file));
			const failure = await refusalOf(
				restore(funded, earlier + SIGNER_SUFFIX, target, binding)
			);
			expect(failure.code).to.equal('SIGNER_MISSING');
			files.forEach((file, i) =>
				expect(fs.readFileSync(file).equals(saved[i])).to.equal(true)
			);
			expect(fs.existsSync(target + '.restored')).to.equal(false);
		} finally {
			release();
			live.close();
		}
	});

	it('retries when a pending opening is signed between copies, even though the candidate was already saved', async () => {
		const live = await existingNodes(s);
		const backup = FinalOpeningAuthority.prototype.backup;
		try {
			const id = await pendingOpening(live);
			const { store, binding } = live.wallets[0];
			const dest = path.join(s.dir(), 'signed-during-copy.db');
			let calls = 0;
			FinalOpeningAuthority.prototype.backup = async function (
				file
			): Promise<void> {
				if (++calls === 1) await live.pump();
				return backup.call(this, file);
			};
			await store.backupPair(dest);
			expect(store.openFinalChannelIds()).to.deep.equal([id]);
			const moved = SqliteStorage.openFinalWallet(dest, binding, {
				onlyCopy: true
			});
			try {
				expect(moved.openFinalChannelIds()).to.deep.equal([id]);
				expect(moved.loadFinalLocalTxSignatures(id)).to.deep.equal(
					store.loadFinalLocalTxSignatures(id)
				);
			} finally {
				moved.close();
			}
			expect(calls).to.equal(2);
		} finally {
			FinalOpeningAuthority.prototype.backup = backup;
			live.close();
		}
	});

	it('refuses a pending opening snapshot before replacing either file if the intact signer has since signed it', async () => {
		const live = await existingNodes(s);
		try {
			const id = await pendingOpening(live);
			const { store, binding } = live.wallets[0];
			const snapshot = path.join(s.dir(), 'pending.db');
			const target = path.join(s.dir(), 'newer.db');
			await store.backup(snapshot);
			await live.pump();
			expect(store.openFinalChannelIds()).to.deep.equal([id]);
			await store.backupPair(target);
			const files = [target, target + SIGNER_SUFFIX];
			const saved = files.map((file) => fs.readFileSync(file));
			const failure = await refusalOf(
				restoreDbFile(snapshot, target, {
					binding,
					allowUnauthenticated: true,
					macKey: Buffer.alloc(32)
				})
			);
			expect(failure.code).to.equal('WALLET_OUTDATED');
			expect(failure.channelIds).to.deep.equal([id]);
			files.forEach((file, i) =>
				expect(fs.readFileSync(file).equals(saved[i])).to.equal(true)
			);
			expect(fs.existsSync(target + '.restored')).to.equal(false);
			const intact = SqliteStorage.openFinalWallet(target, binding, {
				onlyCopy: true
			});
			try {
				expect(intact.openFinalChannelIds()).to.deep.equal([id]);
			} finally {
				intact.close();
			}
		} finally {
			live.close();
		}
	});

	it('can recover a pending opening from a later payment, while still requiring onlyCopy', async () => {
		const live = await existingNodes(s);
		try {
			const id = await pendingOpening(live);
			const { store, binding } = live.wallets[0];
			const snapshot = path.join(s.dir(), 'pending-before-payment.db');
			const target = path.join(s.dir(), 'after-payment.db');
			await store.backup(snapshot);
			await live.pump();
			await live.mine(7);
			await paid(live, 0, 450_000);
			const latest = finalBalance(live);
			await store.backupPair(target);
			await restoreDbFile(snapshot, target, {
				binding,
				allowUnauthenticated: true,
				macKey: Buffer.alloc(32)
			});
			expect(
				codeOf(() => SqliteStorage.downgradeFinalWallet(target, binding))
			).to.equal('FINAL_CHANNEL_OPEN');
			expect(
				codeOf(() => SqliteStorage.openFinalWallet(target, binding, {}).close())
			).to.equal('WALLET_MOVED');
			live.change(0, (w) => {
				w.file = target;
				w.onlyCopy = true;
			});
			expect(live.wallets[0].store.openFinalChannelIds()).to.deep.equal([id]);
			await live.meet();
			expect(finalBalance(live)).to.equal(latest);
			await paid(live, 1, 280_000);
		} finally {
			live.close();
		}
	});

	it('checks for the signed exit on a moved pending opening before rebinding the signer', async () => {
		const live = await existingNodes(s);
		try {
			const id = await pendingOpening(live);
			const { store, binding } = live.wallets[0];
			const pending = path.join(s.dir(), 'pending-pair.db');
			const finished = path.join(s.dir(), 'finished.db');
			await store.backupPair(pending);
			const early = SqliteStorage.openFinalWallet(pending, binding, {
				onlyCopy: true
			});
			try {
				expect(early.loadFinalOpening(id)?.channelId).to.equal(id);
			} finally {
				early.close();
			}
			await live.pump();
			await store.backupPair(finished);
			const signer = pending + SIGNER_SUFFIX;
			fs.copyFileSync(finished + SIGNER_SUFFIX, signer);
			const before = fs.readFileSync(signer);
			expect(
				codeOf(() =>
					SqliteStorage.openFinalWallet(pending, binding, { onlyCopy: true })
				)
			).to.equal('WALLET_OUTDATED');
			expect(fs.readFileSync(signer).equals(before)).to.equal(true);
		} finally {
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
