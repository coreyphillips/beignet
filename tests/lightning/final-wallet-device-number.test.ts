/**
 * #2399: an original wallet is its database and the signer beside it, told
 * from a copy by path, inode and birth time. A device number says nothing of
 * a file: the system hands it out when it mounts the volume, so a reboot can
 * change it while both files stay as they are.
 */
import { expect } from 'chai';
import { rejects } from 'assert';
import Database from 'better-sqlite3';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { getPublicKey } from '../../src/lightning/crypto/ecdh';
import { encodeTxCompleteMessage } from '../../src/lightning/message/interactive-tx';
import {
	installOpeningAuthority,
	SIGNER_SUFFIX
} from '../../src/lightning/storage/final-opening-authority';
import {
	finalWalletIdentity,
	installFreshWallet,
	installWalletMarker,
	type IFinalWalletBinding
} from '../../src/lightning/storage/final-wallet-format';
import { SqliteStorage } from '../../src/lightning/storage/sqlite-storage';
import {
	generateFinalGeneration,
	type FinalGeneration
} from './helpers/final-generation';
import { localFundingSecret, opening } from './helpers/final-opening';
import {
	reportedVolume,
	type IReportedVolume
} from './helpers/reported-volume';
import { seedFor } from './helpers/taproot-revoked-fixture';

const LOCKED_OUT = 'New opening signatures require the original wallet device';
const CHANGED = 'Original opening signer files have changed';

function peerPromise(id: string, first: number): Buffer {
	const publicNonce = (n: number): Buffer =>
		Buffer.concat([getPublicKey(seedFor(n)), getPublicKey(seedFor(n + 1))]);
	return encodeTxCompleteMessage({
		channelId: Buffer.from(id, 'hex'),
		commitNonces: { current: publicNonce(first), next: publicNonce(first + 2) }
	});
}

/**
 * A wallet as the releases up to 0.47.10 leave a new one, with no claim in
 * its signer: createFinalWallet() without the open that ends it.
 */
function earlierWallet(file: string, binding: IFinalWalletBinding): void {
	const key = binding.encryptionKey;
	const identity = finalWalletIdentity(file, binding);
	installFreshWallet(file, (stage): void => {
		const staged = new SqliteStorage(stage, undefined, { encryptionKey: key });
		try {
			staged.open();
			installWalletMarker(staged['db'], key, identity);
			installOpeningAuthority(stage, file, staged['db'], key, identity, true);
			staged.checkpoint();
		} finally {
			staged.close();
		}
	});
}

describe('An original wallet on another device number (#2399)', function () {
	this.timeout(60000);
	let dir: string, file: string, signer: string;
	let binding: IFinalWalletBinding;
	let volume: IReportedVolume;

	beforeEach((): void => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'beignet-device-number-'));
		file = path.join(dir, 'regtest.db');
		signer = file + SIGNER_SUFFIX;
		binding = generateFinalGeneration(1).binding;
		volume = reportedVolume(dir);
	});
	afterEach((): void => {
		volume.restore();
		fs.rmSync(dir, { recursive: true, force: true });
	});

	/** Open the wallet, run `use` on it and close it again. */
	function opened<T>(use: (store: SqliteStorage) => T, at = file): T {
		const store = SqliteStorage.openFinalWallet(at, binding);
		try {
			return use(store);
		} finally {
			store.close();
		}
	}
	/** The next channel key index, which only the original can claim. */
	const nextKey = (store: SqliteStorage): number =>
		store.allocateFinalChannelKeyIndex(1);
	/** Opened twice: a refused open must leave nothing that admits the next. */
	function refused(at = file): void {
		for (const time of ['first', 'second'])
			opened((store): void => {
				expect(store.canSignFinalOpening, time).to.equal(false);
				expect((): number => nextKey(store), time).to.throw(LOCKED_OUT);
			}, at);
	}
	/** Run SQL on the signer of a closed wallet. */
	function onSigner(sql: string): void {
		const db = new Database(signer, { fileMustExist: true });
		try {
			db.exec(sql);
		} finally {
			db.close();
		}
	}
	/** Hold both files by their inodes. The result puts each back in its place. */
	function held(): () => void {
		for (const f of [file, signer]) fs.linkSync(f, f + '.held');
		return (): void => {
			for (const f of [file, signer]) {
				volume.report(f);
				fs.rmSync(f, { force: true });
				fs.renameSync(f + '.held', f);
			}
		};
	}

	for (const generation of [1, 2, 3, 4, 5, 6] as FinalGeneration[])
		it(`a new wallet of generation ${generation} is the original on a second and a third number, and on its own again`, (): void => {
			({ binding } = generateFinalGeneration(generation));
			SqliteStorage.createFinalWallet(file, binding).close();
			for (const dev of [volume.own + 1n, volume.own + 2n, undefined]) {
				volume.mount(dev);
				opened((store): void =>
					store.assertFinalDaemonIdentity(binding.nodeId)
				);
			}
		});

	it('holds an opening to the claims on record, also in a wallet that was rolled back', (): void => {
		const c = opening();
		const promise = peerPromise(c.channelId, 700);
		const other = peerPromise(c.channelId, 740);
		const store = SqliteStorage.createFinalWallet(file, binding);
		store.rememberFinalOpening(c);
		store.close();
		const before = fs.readFileSync(file);
		const sent = opened((original): Buffer => {
			expect(nextKey(original)).to.equal(1);
			original.rememberFinalPeerTxComplete(c.channelId, promise);
			return original.finalOpeningTxComplete(c.channelId, localFundingSecret);
		});
		for (const [i, dev] of [volume.own + 1n, volume.own + 2n].entries()) {
			volume.mount(dev);
			// In place, so the database keeps its inode and birth time.
			fs.writeFileSync(file, before);
			opened((original): void => {
				expect((): void =>
					original.rememberFinalPeerTxComplete(c.channelId, other)
				).to.throw('Opening signer transcript changed');
				original.rememberFinalPeerTxComplete(c.channelId, promise);
				expect(
					original.finalOpeningTxComplete(c.channelId, localFundingSecret)
				).to.deep.equal(sent);
				expect(nextKey(original), 'no index twice').to.equal(i + 2);
			});
		}
	});

	it('keeps an open wallet signing when the number changes under it', (): void => {
		const store = SqliteStorage.createFinalWallet(file, binding);
		try {
			volume.mount(volume.own + 1n);
			store.assertFinalDaemonIdentity(binding.nodeId);
			expect(nextKey(store)).to.equal(1);
		} finally {
			store.close();
		}
	});

	it('a wallet of an earlier version signs on any number once it was opened on its own', (): void => {
		earlierWallet(file, binding);
		SqliteStorage.openFinalWallet(file, binding).close();
		for (const [i, dev] of [volume.own + 1n, volume.own + 2n].entries()) {
			volume.mount(dev);
			expect(opened(nextKey)).to.equal(i + 1);
		}
	});

	it('a wallet of an earlier version whose number changed first stays refused until the number is back', (): void => {
		earlierWallet(file, binding);
		const before = fs.readFileSync(signer);
		volume.mount(volume.own + 1n);
		refused();
		expect(fs.readFileSync(signer), 'nothing written').to.deep.equal(before);
		volume.mount();
		expect(opened(nextKey)).to.equal(1);
		volume.mount(volume.own + 1n);
		expect(opened(nextKey)).to.equal(2);
	});

	for (const [what, event] of [
		['the claim', 'INSERT ON claims'],
		['the claim count', 'UPDATE ON final_opening_signer']
	])
		it(`a signer that cannot store ${what} opens on its own number, and is bound by the next open`, (): void => {
			earlierWallet(file, binding);
			onSigner(
				`CREATE TRIGGER full BEFORE ${event} BEGIN SELECT RAISE(ABORT, 'simulated write failure'); END`
			);
			opened((store): void => {
				store.assertFinalDaemonIdentity(binding.nodeId);
				store['openingAuthority']!['db'].exec('DROP TRIGGER full');
				expect(nextKey(store)).to.equal(1);
				volume.report(signer, { ino: 1n });
				expect((): number => nextKey(store)).to.throw(CHANGED);
				volume.report(signer);
			});
			volume.mount(volume.own + 1n);
			refused();
			volume.mount();
			expect(opened(nextKey)).to.equal(2);
			volume.mount(volume.own + 1n);
			expect(opened(nextKey)).to.equal(3);
		});

	it('goes by the number too where the file system reports no birth time', (): void => {
		volume.mount(undefined, true);
		SqliteStorage.createFinalWallet(file, binding).close();
		expect(opened(nextKey)).to.equal(1);
		volume.mount(volume.own + 1n, true);
		refused();
		volume.mount(undefined, true);
		expect(opened(nextKey)).to.equal(2);
	});

	const both = (
		put: (from: string, to: string) => void,
		...to: string[]
	): string => {
		const at = path.join(dir, ...to);
		fs.mkdirSync(path.dirname(at), { recursive: true });
		for (const suffix of ['', SIGNER_SUFFIX]) put(file + suffix, at + suffix);
		return at;
	};
	const copyInPlace = (f: string): void => {
		fs.rmSync(f);
		fs.copyFileSync(f + '.held', f);
	};
	const linkInPlace = (f: string): void => {
		fs.rmSync(f);
		fs.symlinkSync(f + '.held', f);
	};
	const anotherInode = (f: string): void => volume.report(f, { ino: 1n });
	const bornLater = (f: string): void => {
		const { birthtimeNs } = fs.statSync(f, { bigint: true });
		volume.report(f, { birthtimeNs: birthtimeNs + 1n });
	};

	/** What makes a wallet a copy, or its signer another one. The result is where to open it. */
	const changes: [string, () => string | void][] = [
		['renamed', (): string => both(fs.renameSync, 'other.db')],
		['moved', (): string => both(fs.renameSync, 'other', 'regtest.db')],
		['copied', (): string => both(fs.copyFileSync, 'other', 'regtest.db')],
		[
			'whose files are both copies in their place',
			(): void => [file, signer].forEach(copyInPlace)
		],
		['whose database is a copy in its place', (): void => copyInPlace(file)],
		['whose signer is a copy in its place', (): void => copyInPlace(signer)],
		['whose database has another inode', (): void => anotherInode(file)],
		['whose signer has another inode', (): void => anotherInode(signer)],
		['whose database was born later', (): void => bornLater(file)],
		['whose signer was born later', (): void => bornLater(signer)],
		['whose signer is gone', (): void => fs.rmSync(signer)],
		['whose signer is a link', (): void => linkInPlace(signer)],
		[
			"whose signer's journal is a directory",
			(): void => fs.mkdirSync(signer + '-journal')
		],
		[
			'whose signer is that of another wallet of the seed',
			(): void => {
				const other = path.join(dir, 'other.db');
				SqliteStorage.createFinalWallet(other, { ...binding }).close();
				fs.writeFileSync(signer, fs.readFileSync(other + SIGNER_SUFFIX));
			}
		],
		['whose signer is empty', (): void => fs.truncateSync(signer)],
		[
			'whose signer is damaged',
			(): void => fs.writeFileSync(signer, 'damaged')
		],
		[
			'whose signer has no claims table',
			(): void => onSigner('DROP TABLE claims')
		]
	];
	/** The same for the first and the last claim on record. */
	const lost = ['min', 'max'].flatMap((end): typeof changes => {
		const which = `WHERE rowid=(SELECT ${end}(rowid) FROM claims)`;
		return [
			[
				`whose signer lost its ${end} claim`,
				(): void => onSigner(`DELETE FROM claims ${which}`)
			],
			[
				`whose signer holds its ${end} claim in another slot`,
				(): void => onSigner(`UPDATE claims SET slot=slot||'x' ${which}`)
			]
		];
	});

	/** Refuse the wallet after `change`, and admit it once both files are back. */
	function refusedAfter(change: () => string | void): void {
		const content = fs.readFileSync(signer);
		const putBack = held();
		refused(change() ?? file);
		putBack();
		fs.rmSync(signer + '-journal', { recursive: true, force: true });
		fs.writeFileSync(signer, content);
	}

	for (const number of ['its own', 'another'])
		for (const [name, change] of [...changes, ...lost])
			it(`refuses a wallet ${name}, on ${number} number`, (): void => {
				const store = SqliteStorage.createFinalWallet(file, binding);
				expect(nextKey(store)).to.equal(1);
				store.close();
				if (number === 'another') volume.mount(volume.own + 1n);
				refusedAfter(change);
				expect(opened(nextKey), 'the original').to.equal(2);
			});

	for (const [name, change] of changes)
		it(`refuses a wallet of an earlier version ${name}, and binds nothing`, (): void => {
			earlierWallet(file, binding);
			refusedAfter(change);
			expect(opened(nextKey), 'the original').to.equal(1);
		});

	for (const number of ['its own', 'another'])
		it(`stops an open wallet once a file changes, on ${number} number`, (): void => {
			SqliteStorage.createFinalWallet(file, binding).close();
			if (number === 'another') volume.mount(volume.own + 1n);
			opened((store): void => {
				store.assertFinalDaemonIdentity(binding.nodeId);
				const authority = store['openingAuthority']!;
				const uses: [string, () => unknown][] = [
					['the daemon check', (): void => authority.assertDaemonEnrollment()],
					['a nonce', (): Buffer => authority.nonceContext(Buffer.alloc(32))],
					['a claim', (): unknown => authority.claim('a/b', '11'.repeat(32))],
					['a read', (): unknown => authority.lifecycleEntry('a')],
					['a key', (): number => nextKey(store)]
				];
				const files: [string, (f: string) => void, string][] = [
					['another inode', anotherInode, CHANGED],
					['born later', bornLater, CHANGED],
					['a copy', copyInPlace, CHANGED],
					['a link', linkInPlace, 'Invalid original wallet file'],
					['gone', (f): void => fs.rmSync(f), 'ENOENT']
				];
				for (const f of [file, signer])
					for (const [name, change, error] of files) {
						const putBack = held();
						change(f);
						for (const [use, run] of uses)
							expect(run, `${path.basename(f)}, ${name}: ${use}`).to.throw(
								error
							);
						putBack();
					}
				for (const [, run] of uses) run();
			});
		});

	it('refuses a link in the place of the database', (): void => {
		SqliteStorage.createFinalWallet(file, binding).close();
		volume.mount(volume.own + 1n);
		const putBack = held();
		linkInPlace(file);
		expect((): number => opened(nextKey)).to.throw(
			'Final wallet path must name a regular file'
		);
		putBack();
		expect(opened(nextKey)).to.equal(1);
	});

	it('backs up from another number as from its own, with nothing of the signer in it', async (): Promise<void> => {
		const c = opening();
		const early = path.join(dir, 'early.db');
		const late = path.join(dir, 'late.db');
		const schema = (at: string): unknown[] => {
			const db = new Database(at, { readonly: true });
			try {
				return db.prepare('SELECT name, sql FROM sqlite_schema').all();
			} finally {
				db.close();
			}
		};
		const original = SqliteStorage.createFinalWallet(file, binding);
		try {
			original.rememberFinalOpening(c);
			await original.backup(early);
		} finally {
			original.close();
		}
		const expected = schema(early);
		volume.mount(volume.own + 1n);
		const store = SqliteStorage.openFinalWallet(file, binding);
		try {
			expect(nextKey(store)).to.equal(1);
			for (const at of [early, late, late]) await store.backup(at);
			await rejects(
				(): Promise<void> => store.backup(file),
				/Cannot replace an original final wallet with a backup/
			);
			const source = new Database(late, { readonly: true });
			try {
				store['openingAuthority']!.verifyAssetBackupLineage(
					source,
					binding.encryptionKey,
					finalWalletIdentity(file, binding)
				);
			} finally {
				source.close();
			}
		} finally {
			store.close();
		}
		for (const at of [early, late]) {
			expect(schema(at)).to.deep.equal(expected);
			expect(fs.existsSync(at + SIGNER_SUFFIX)).to.equal(false);
			refused(at);
			expect(
				opened((backup): unknown[] => backup.loadFinalOpenings(), at)
			).to.deep.equal([c]);
		}
		// A backup in the original's own inode, beside the original's signer.
		fs.writeFileSync(file, fs.readFileSync(late));
		refused();
	});
});
