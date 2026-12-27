/**
 * An earlier release over an original wallet this version opened (#2399).
 *
 * This version tells an original wallet's files by path, inode and birth
 * time, and keeps that as one more claim in the signer. An earlier release
 * goes by the device number too. It has to open the wallet as before while
 * the volume has the number the wallet was made on: every claim must decrypt
 * under its slot, and the count tag must cover it.
 *
 * The first case holds the signer to the rules of 0.47.10, copied here. The
 * others drive the published releases. They are not a dependency of this
 * repository, so each suite runs when its variable names an installed copy,
 * and is skipped without it:
 *
 *   npm install --prefix "$DIR" beignet@0.47.10
 *   BEIGNET_RELEASED_0_47_10="$DIR/node_modules/beignet" \
 *     npx mocha -r ts-node/register tests/lightning/final-wallet-device-number-downgrade.test.ts
 */
import { expect } from 'chai';
import { createHash, createHmac } from 'crypto';
import Database from 'better-sqlite3';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { decryptValue, hkdfKey } from '../../src/lightning/storage/encryption';
import {
	finalWalletIdentity,
	type IFinalWalletBinding
} from '../../src/lightning/storage/final-wallet-format';
import type { generateFinalDaemonWallet } from '../../src/lightning/storage/final-wallet-generation';
import { SqliteStorage } from '../../src/lightning/storage/sqlite-storage';
import {
	finalGenerationFlags,
	generateFinalGeneration,
	type FinalGeneration
} from './helpers/final-generation';
import { localFundingSecret, opening } from './helpers/final-opening';
import {
	reportedVolume,
	type IReportedVolume
} from './helpers/reported-volume';

const LOCKED_OUT = 'New opening signatures require the original wallet device';
const SIGNER = '.opening-signer';

const sha = (value: string | Buffer): string =>
	createHash('sha256').update(value).digest('hex');

/** The claims 0.47.10 reads in a wallet it admits, or null when it is not the original to it. */
function claimsAsBefore(
	file: string,
	binding: IFinalWalletBinding
): string[] | null {
	const seal = hkdfKey(
		binding.encryptionKey,
		'beignet-opening-authority-v1/' + finalWalletIdentity(file, binding)
	);
	const descriptor = (f: string): string => {
		const info = fs.lstatSync(f, { bigint: true });
		return sha(
			JSON.stringify([
				path.join(fs.realpathSync(path.dirname(f)), path.basename(f)),
				String(info.dev),
				String(info.ino),
				String(info.birthtimeNs)
			])
		);
	};
	const wallet = new Database(file, { readonly: true });
	const signer = new Database(file + SIGNER, { readonly: true });
	try {
		const origin = decryptValue(
			seal,
			wallet
				.prepare('SELECT signer_binding FROM final_wallet_format WHERE id=1')
				.pluck()
				.get() as string
		);
		const [walletFile, signerFile, lineage] = JSON.parse(origin);
		if (
			descriptor(file) !== walletFile ||
			descriptor(file + SIGNER) !== signerFile
		)
			return null;
		const { device, tag } = signer
			.prepare(
				'SELECT device, claim_count_tag AS tag FROM final_opening_signer WHERE id=1'
			)
			.get() as { device: string; tag: string };
		const [claimedOrigin, deviceHex] = JSON.parse(decryptValue(seal, device));
		const secret = Buffer.from(deviceHex, 'hex');
		expect(claimedOrigin).to.equal(origin);
		expect(sha(secret)).to.equal(lineage);
		const rows = signer.prepare('SELECT slot, claim FROM claims').all() as {
			slot: string;
			claim: string;
		}[];
		expect(tag, 'the claim count').to.equal(
			createHmac('sha256', secret)
				.update('beignet-opening-claim-count-v1/' + rows.length)
				.digest('hex')
		);
		return rows.map(({ slot, claim }): string => {
			const { transcript, result } = JSON.parse(
				decryptValue(
					hkdfKey(secret, 'beignet-opening-transcript-v1/' + slot),
					claim
				)
			);
			expect(transcript, slot).to.be.a('string');
			if (result !== null) expect(result, slot).to.match(/^([0-9a-f]{2})+$/);
			return slot;
		});
	} finally {
		wallet.close();
		signer.close();
	}
}

interface IRelease {
	SqliteStorage: typeof SqliteStorage;
	generateFinalDaemonWallet: typeof generateFinalDaemonWallet;
}

function release(at: string): IRelease {
	const from = (file: string): unknown =>
		// eslint-disable-next-line @typescript-eslint/no-var-requires
		require(path.join(at, 'dist', 'lightning', 'storage', file));
	return {
		...(from('sqlite-storage.js') as Pick<IRelease, 'SqliteStorage'>),
		...(from('final-wallet-generation.js') as Pick<
			IRelease,
			'generateFinalDaemonWallet'
		>)
	};
}

describe('An original wallet this version opened, in an earlier release (#2399)', function () {
	this.timeout(60000);
	let dir: string, file: string;
	let volume: IReportedVolume;

	beforeEach((): void => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'beignet-device-down-'));
		file = path.join(dir, 'regtest.db');
		volume = reportedVolume(dir);
	});
	afterEach((): void => {
		volume.restore();
		fs.rmSync(dir, { recursive: true, force: true });
	});

	function opened<T>(
		{ SqliteStorage: Storage }: Pick<IRelease, 'SqliteStorage'>,
		binding: IFinalWalletBinding,
		use: (store: SqliteStorage) => T
	): T {
		const store = Storage.openFinalWallet(file, binding);
		try {
			return use(store);
		} finally {
			store.close();
		}
	}
	const current = { SqliteStorage };
	/** The next channel key index of a wallet that is the original. */
	const nextKey =
		({ nodeId }: IFinalWalletBinding): ((store: SqliteStorage) => number) =>
		(store): number => {
			store.assertFinalDaemonIdentity(nodeId);
			return store.allocateFinalChannelKeyIndex(1);
		};

	it('reads by the rules of 0.47.10 on its own number, and is refused by them on another', (): void => {
		const { binding } = generateFinalGeneration(6);
		SqliteStorage.createFinalWallet(file, binding).close();
		const made = claimsAsBefore(file, binding);
		volume.mount(volume.own + 1n);
		expect(opened(current, binding, nextKey(binding))).to.equal(1);
		expect(claimsAsBefore(file, binding)).to.equal(null);
		volume.mount();
		expect(claimsAsBefore(file, binding)).to.have.members([
			...made!,
			'key-allocation/0000000001'
		]);
	});

	for (const version of ['0.47.9', '0.47.10']) {
		const at =
			process.env['BEIGNET_RELEASED_' + version.replace(/\./g, '_')] ?? '';
		(at ? describe : describe.skip)('beignet ' + version, (): void => {
			for (const generation of [1, 6] as FinalGeneration[]) {
				it(`opens a wallet of generation ${generation} with its claims, and this version goes on after it`, (): void => {
					const old = release(at);
					const { binding } = generateFinalGeneration(generation);
					const key = nextKey(binding);
					const c = opening();
					const sign = (store: SqliteStorage): Buffer =>
						store.finalOpeningTxComplete(c.channelId, localFundingSecret);
					SqliteStorage.createFinalWallet(file, binding).close();
					volume.mount(volume.own + 1n);
					const sent = opened(current, binding, (store): Buffer => {
						expect(key(store)).to.equal(1);
						store.rememberFinalOpening(c);
						return sign(store);
					});
					volume.mount();
					opened(old, binding, (store): void => {
						expect(key(store)).to.equal(2);
						expect(sign(store)).to.deep.equal(sent);
						expect((): unknown =>
							store['openingAuthority']!.claim(
								'tx_complete/local/' + c.channelId,
								'11'.repeat(32)
							)
						).to.throw('Opening signer transcript changed');
						store.rememberFinalOpening(opening(true));
					});
					volume.mount(volume.own + 2n);
					opened(current, binding, (store): void => {
						expect(key(store)).to.equal(3);
						expect(sign(store)).to.deep.equal(sent);
						expect(store.loadFinalOpenings()).to.have.deep.members([
							c,
							opening(true)
						]);
					});
				});

				it(`refuses a wallet of generation ${generation} on another number as before, and leaves its signer alone`, (): void => {
					const old = release(at);
					const { binding } = generateFinalGeneration(generation);
					SqliteStorage.createFinalWallet(file, binding).close();
					const before = fs.readFileSync(file + SIGNER);
					volume.mount(volume.own + 1n);
					opened(old, binding, (store): void => {
						expect(store.canSignFinalOpening).to.equal(false);
						expect((): number => nextKey(binding)(store)).to.throw(LOCKED_OUT);
					});
					expect(fs.readFileSync(file + SIGNER)).to.deep.equal(before);
					volume.mount();
					expect(opened(old, binding, nextKey(binding))).to.equal(1);
				});

				it(`hands over a wallet of generation ${generation} it made, and opens it again after this version`, (): void => {
					const old = release(at);
					const { binding } = (
						old.generateFinalDaemonWallet as (
							...flags: boolean[]
						) => ReturnType<typeof generateFinalDaemonWallet>
					)(...finalGenerationFlags(generation));
					const key = nextKey(binding);
					const c = opening();
					const sign = (store: SqliteStorage): Buffer =>
						store.finalOpeningTxComplete(c.channelId, localFundingSecret);
					old.SqliteStorage.createFinalWallet(file, binding).close();
					expect(claimsAsBefore(file, binding), 'a new wallet').to.deep.equal(
						[]
					);
					const sent = opened(old, binding, (store): Buffer => {
						expect(key(store)).to.equal(1);
						store.rememberFinalOpening(c);
						return sign(store);
					});
					expect(opened(current, binding, key)).to.equal(2);
					expect(opened(old, binding, key)).to.equal(3);
					volume.mount(volume.own + 1n);
					opened(current, binding, (store): void => {
						expect(key(store)).to.equal(4);
						expect(sign(store)).to.deep.equal(sent);
					});
				});
			}
		});
	}
});
