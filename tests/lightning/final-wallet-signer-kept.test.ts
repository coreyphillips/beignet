/**
 * A signer that has signed for a channel, beside a database that does not know
 * that channel: an older copy, or one that was made there. Whatever is done
 * then, the newest database can come back, and its signer is there for it.
 */
import fs from 'fs';
import path from 'path';
import { expect } from 'chai';
import {
	finalDataLossKey,
	finalDataLossRow
} from '../../src/lightning/storage/final-data-loss';
import type {
	FinalWalletError,
	IFinalWalletBinding
} from '../../src/lightning/storage/final-wallet-format';
import { SqliteStorage } from '../../src/lightning/storage/sqlite-storage';
import { scratch, type Scratch } from './helpers/channel-type-pairs';
import { conversionInit } from './helpers/conversion-managers';
import { existingNodes } from './helpers/existing-wallet';
import { copyWallet, NamedFiles, SIGNER } from './helpers/wallet-files';

describe('The signer of a channel that the database beside it does not know', function () {
	this.timeout(240_000);
	let s: Scratch;
	let binding: IFinalWalletBinding;
	let id: string;
	let newest: string;
	/** The wallet before its upgrade, after it but before the channel, and before the last payment. */
	let ordinary: string;
	let earlier: string;
	let unpaid: string;
	/** The channel before it has met its peer again, and after that, with no payment yet. */
	let opened: string;
	let met: string;
	before(async (): Promise<void> => {
		conversionInit();
		s = scratch('signer-kept-');
		const live = await existingNodes(s);
		const copy = (): string => {
			let to = '';
			live.change(0, ({ file }) => {
				to = copyWallet(file, path.join(s.dir(), 'lightning.db'));
			});
			return to;
		};
		ordinary = copy();
		live.upgrade(0);
		live.upgrade(1);
		earlier = copy();
		await live.meet();
		id = await live.openFinal(600_000);
		opened = copy();
		await live.meet();
		met = copy();
		// The ordinary channel has too little for these two.
		for (const from of [0, 1] as const) {
			unpaid = copy();
			await live.meet();
			live.pay(from, 400_000 - 50_000 * from);
			await live.pump();
		}
		live.close();
		live.wallets[0].store.close();
		({ file: newest, binding } = live.wallets[0]);
	});
	after((): void => s.release());

	const drop = (file: string): void => {
		for (const suffix of ['', '-wal', '-shm'])
			fs.rmSync(file + suffix, { force: true });
	};
	/** A folder with the newest signer, and `db` beside it. */
	const folder = (db: string): string => {
		const file = copyWallet(newest, path.join(s.dir(), 'lightning.db'));
		drop(file);
		fs.copyFileSync(db, file);
		return file;
	};
	const signers = (file: string): string[] =>
		fs
			.readdirSync(path.dirname(file))
			.filter((name) => name.includes(SIGNER))
			.map((name) => name.slice(path.basename(file).length))
			.sort();
	/** The newest database is put back, with the signer at `from`. It starts as on the day it was copied. */
	const comesBack = (file: string, from = SIGNER + '.1'): void => {
		drop(file);
		fs.copyFileSync(newest, file);
		if (from !== SIGNER) fs.renameSync(file + from, file + SIGNER);
		const store = SqliteStorage.openFinalWallet(file, binding, {
			onlyCopy: true
		});
		try {
			expect(store.openFinalChannelIds()).to.deep.equal([id]);
		} finally {
			store.close();
		}
	};
	const codeOf = (act: () => unknown): string | undefined => {
		try {
			act();
		} catch (error) {
			return (error as { code: string }).code;
		}
		return undefined;
	};

	it('gets another name when the database from before the upgrade is upgraded', () => {
		const file = folder(ordinary);
		const upgrade = (): unknown =>
			SqliteStorage.upgradeToFinalWallet(file, binding);
		expect(upgrade()).to.deep.equal({ upgraded: true });
		expect(signers(file)).to.deep.equal([SIGNER, SIGNER + '.1']);
		comesBack(file);
	});

	it('gets another name when a wallet is made where the database is gone, and no name twice', () => {
		const file = folder(ordinary);
		for (const names of [
			[SIGNER, SIGNER + '.1'],
			[SIGNER, SIGNER + '.1', SIGNER + '.2']
		]) {
			drop(file);
			fs.copyFileSync(newest + SIGNER, file + SIGNER);
			const made = new SqliteStorage(file, undefined, {
				encryptionKey: Buffer.from(binding.encryptionKey)
			});
			made.open();
			made.close();
			SqliteStorage.upgradeToFinalWallet(file, binding);
			expect(signers(file)).to.deep.equal(names);
		}
		comesBack(file, SIGNER + '.2');
	});

	it('gets another name when a database of an earlier upgrade starts', () => {
		const first = copyWallet(ordinary, path.join(s.dir(), 'lightning.db'));
		SqliteStorage.upgradeToFinalWallet(first, binding);
		const file = folder(first);
		const store = SqliteStorage.openFinalWallet(file, binding, {});
		expect(store.signerAtStart).to.equal('made');
		store.close();
		expect(signers(file)).to.deep.equal([SIGNER, SIGNER + '.1']);
		comesBack(file);
	});

	it('gets another name on the way back of a wallet that is an ordinary one', () => {
		const file = folder(ordinary);
		expect(SqliteStorage.downgradeFinalWallet(file, binding)).to.deep.equal({
			downgraded: false
		});
		expect(signers(file)).to.deep.equal([SIGNER + '.1']);
		comesBack(file);
	});

	it('stops the way back of a wallet that a start refuses too', () => {
		const file = folder(earlier);
		for (const act of [
			(): unknown => SqliteStorage.openFinalWallet(file, binding, {}),
			(): unknown => SqliteStorage.downgradeFinalWallet(file, binding)
		])
			expect(codeOf(act)).to.equal('WALLET_OUTDATED');
		expect(signers(file)).to.deep.equal([SIGNER]);
		comesBack(file, SIGNER);
	});

	it('gets another name where it does not read', () => {
		const file = folder(ordinary);
		const fd = fs.openSync(file + SIGNER, 'r+');
		fs.writeSync(fd, Buffer.alloc(4_096, 0xff), 0, 4_096, 4_096);
		fs.closeSync(fd);
		SqliteStorage.upgradeToFinalWallet(file, binding);
		expect(signers(file)).to.deep.equal([SIGNER, SIGNER + '.1']);
	});

	it('gets another name on a device with names and no folders', () => {
		const file = folder(ordinary);
		const files = new NamedFiles();
		SqliteStorage.upgradeToFinalWallet(file, binding, { files });
		expect(signers(file)).to.deep.equal([SIGNER, SIGNER + '.1']);
		expect(files.calls).to.include('rename lightning.db' + SIGNER);
	});

	for (const first of [false, true])
		it(`is asked for where an older one is beside the newest database${
			first ? ', before the first payment too' : ''
		}`, () => {
			const file = folder(first ? met : newest);
			fs.copyFileSync((first ? opened : unpaid) + SIGNER, file + SIGNER);
			try {
				SqliteStorage.openFinalWallet(file, binding, { onlyCopy: true });
				expect.fail('not refused');
			} catch (error) {
				const { code, channelIds, message } = error as FinalWalletError;
				expect([code, channelIds]).to.deep.equal(['SIGNER_MISSING', [id]]);
				expect(message).to.match(/put the newest one back/);
			}
			fs.copyFileSync(newest + SIGNER, file + SIGNER);
			comesBack(file, SIGNER);
		});

	it('is not asked for where the peer has proven that the data is older', () => {
		const file = folder(met);
		const start = (signer: string): SqliteStorage => {
			fs.copyFileSync(signer + SIGNER, file + SIGNER);
			return SqliteStorage.openFinalWallet(file, binding, { onlyCopy: true });
		};
		const store = start(met);
		store.saveMetadata(finalDataLossKey(id), finalDataLossRow());
		store.close();
		start(opened).close();
	});

	it('goes with the way back of its own wallet', () => {
		const file = copyWallet(ordinary, path.join(s.dir(), 'lightning.db'));
		SqliteStorage.upgradeToFinalWallet(file, binding);
		expect(SqliteStorage.downgradeFinalWallet(file, binding)).to.deep.equal({
			downgraded: true
		});
		expect(signers(file)).to.deep.equal([]);
	});
});
