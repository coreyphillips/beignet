/**
 * An upgraded wallet and the releases before the upgrade. 0.47.15 runs it, and
 * runs the one that was taken back as the ordinary wallet that it is again. It
 * refuses one that was bound to another place. 0.47.5 refuses every one that
 * can hold assets. A refusal changes nothing.
 *
 * The releases are not a dependency of this repository, so each suite runs
 * when its variable names an installed copy, and is skipped without it:
 *
 *   npm install --prefix "$DIR" beignet@0.47.15
 *   BEIGNET_RELEASED_0_47_15="$DIR/node_modules/beignet" \
 *     npx mocha -r ts-node/register tests/lightning/final-wallet-upgrade-released.test.ts
 */
import fs from 'fs';
import path from 'path';
import { payments } from 'bitcoinjs-lib';
import { mnemonicToSeedSync } from 'bip39';
import { expect } from 'chai';
import type { BeignetNode } from '../../src/cli/beignet-node';
import { ChannelState } from '../../src/lightning/channel/types';
import { getPublicKey } from '../../src/lightning/crypto/ecdh';
import { PaymentStatus } from '../../src/lightning/node/types';
import { deriveStorageKey } from '../../src/lightning/storage/encryption';
import { SqliteStorage } from '../../src/lightning/storage/sqlite-storage';
import { scratch, type Scratch } from './helpers/channel-type-pairs';
import { conversionInit } from './helpers/conversion-managers';
import {
	existingNodes,
	existingWallet,
	openOrdinary,
	type IExistingNodes,
	type IExistingWallet
} from './helpers/existing-wallet';
import { releasedFinal } from './helpers/released-final';
import { copyWallet, SIGNER } from './helpers/wallet-files';

const ELSEWHERE = payments.p2wpkh({
	pubkey: getPublicKey(Buffer.alloc(32, 99))
}).output!;
const installed = (version: string): string =>
	process.env['BEIGNET_RELEASED_' + version.replace(/\./g, '_')] ?? '';

/** Both files of a wallet, by their bytes. */
const bytes = (file: string): string[] =>
	['', SIGNER].map((suffix) => fs.readFileSync(file + suffix, 'base64'));

/**
 * A daemon of the release `at` starts on the folder of `file`, which is its
 * regtest wallet. Returns what it was refused with.
 */
async function startOf(
	at: string,
	file: string,
	mnemonic: string,
	options: object = {}
): Promise<Error | undefined> {
	// eslint-disable-next-line @typescript-eslint/no-var-requires
	const { BeignetNode: Released } = require(path.join(
		at,
		'dist',
		'cli',
		'beignet-node.js'
	)) as { BeignetNode: typeof BeignetNode };
	try {
		const node = await Released.create({
			network: 'regtest',
			dataDir: path.dirname(file),
			mnemonic,
			electrumHost: '127.0.0.1',
			electrumPort: 65529,
			electrumTls: false,
			autoBootstrap: false,
			autoReconnect: false,
			logLevel: 'silent',
			...options
		});
		await node.destroy();
	} catch (error) {
		return error as Error;
	}
	return undefined;
}

const FLAGS = { finalTaprootWallet: true, assetConversion: true };

for (const version of ['0.47.15', '0.47.5']) {
	const at = installed(version);
	(at ? describe : describe.skip)(
		`A wallet that this version upgraded, and beignet ${version}`,
		function () {
			this.timeout(120_000);
			let s: Scratch;
			const lives: IExistingNodes[] = [];
			before((): void => {
				conversionInit();
			});
			beforeEach((): void => {
				s = scratch('upgraded-released-');
			});
			afterEach((): void => {
				for (const live of lives.splice(0)) live.close();
				s.release();
			});
			/** A wallet whose file is the regtest wallet of a folder. */
			const wallet = (): { file: string; kept: IExistingWallet } => {
				const kept = existingWallet(s);
				kept.store.saveMetadata('a-setting', 'kept');
				kept.store.close();
				const file = path.join(s.dir(), 'regtest.db');
				fs.copyFileSync(kept.file, file);
				expect(
					SqliteStorage.upgradeToFinalWallet(file, kept.binding)
				).to.deep.equal({ upgraded: true });
				return { file, kept };
			};

			if (version === '0.47.5')
				it('is refused, with the options for such a wallet and without', async () => {
					const { file, kept } = wallet();
					const before = bytes(file);
					for (const options of [{}, FLAGS]) {
						expect(
							await startOf(at, file, kept.mnemonic, options)
						).to.be.instanceOf(Error);
						expect(bytes(file)).to.deep.equal(before);
					}
					SqliteStorage.openFinalWallet(file, kept.binding, {}).close();
				});
			else {
				let release: ReturnType<typeof releasedFinal>;
				before((): void => {
					release = releasedFinal(at);
				});
				const live = async (): Promise<IExistingNodes> => {
					const nodes = await existingNodes(s);
					lives.push(nodes);
					nodes.pay(0, 100_000);
					await nodes.pump();
					return nodes;
				};
				const paid = async (
					nodes: IExistingNodes,
					from: 0 | 1,
					sats: number
				): Promise<void> => {
					const payment = nodes.pay(from, sats);
					await nodes.pump();
					expect(payment.status(), `${sats} from side ${from}`).to.equal(
						PaymentStatus.COMPLETED
					);
				};
				/** The payments of side 0, as its node lists them. */
				const history = (nodes: IExistingNodes): string[] =>
					nodes.nodes[0].node
						.listPayments()
						.map((p) =>
							[
								p.paymentHash.toString('hex'),
								p.direction,
								p.status,
								p.amountMsat
							].join(' ')
						)
						.sort();
				const runs = (nodes: IExistingNodes, old: boolean): void =>
					nodes.change(0, (each) => {
						each.release = old ? release : undefined;
					});

				it('runs it with both kinds of channel, and this version goes on after it', async () => {
					const nodes = await live();
					nodes.upgrade(0);
					nodes.upgrade(1);
					await nodes.meet();
					await nodes.openFinal(600_000);
					await paid(nodes, 0, 400_000);
					await paid(nodes, 1, 350_000);
					await paid(nodes, 0, 750_000);
					await paid(nodes, 1, 500_000);
					const had = history(nodes);
					runs(nodes, true);
					await nodes.meet();
					expect(history(nodes)).to.deep.equal(had);
					await paid(nodes, 0, 20_000);
					await paid(nodes, 1, 10_000);
					runs(nodes, false);
					await nodes.meet();
					expect(history(nodes)).to.have.length(had.length + 2);
					await paid(nodes, 0, 21_000);
					await paid(nodes, 1, 11_000);
					nodes.agree();
				});

				it('runs the one that was taken back after a final channel', async () => {
					const nodes = await live();
					nodes.upgrade(0);
					await nodes.meet();
					nodes.upgrade(1);
					await nodes.meet();
					const final = Buffer.from(await nodes.openFinal(600_000), 'hex');
					await paid(nodes, 0, 400_000);
					await paid(nodes, 0, 400_000);
					nodes.nodes[0].node.closeChannel(final, ELSEWHERE);
					await nodes.pump();
					await nodes.mine(8);
					expect(nodes.nodes[0].node.getChannel(final)!.state).to.equal(
						ChannelState.CLOSED
					);
					const had = history(nodes);
					nodes.downgrade(0);
					expect(nodes.nodes[0].node.listChannels()).to.have.length(1);
					runs(nodes, true);
					await nodes.meet();
					expect(nodes.nodes[0].node.listChannels()).to.have.length(1);
					expect(history(nodes)).to.deep.equal(had);
					// The peer still speaks of the closed channel, in words that an
					// ordinary wallet does not know. It says so, and goes on.
					expect(nodes.nodes[0].errors.splice(0)).to.deep.equal([
						'Undecodable channel_reestablish: Unknown required TLV type: 22'
					]);
					await paid(nodes, 1, 50_000);
					await paid(nodes, 0, 5_000);
					nodes.agree();
				});

				it('runs it from its own start, by its two options, and as the ordinary one after the way back', async () => {
					const { file, kept } = wallet();
					expect(await startOf(at, file, kept.mnemonic, FLAGS)).to.equal(
						undefined
					);
					SqliteStorage.openFinalWallet(file, kept.binding, {}).close();
					SqliteStorage.downgradeFinalWallet(file, kept.binding);
					expect(await startOf(at, file, kept.mnemonic)).to.equal(undefined);
					const store = openOrdinary(
						file,
						deriveStorageKey(mnemonicToSeedSync(kept.mnemonic))
					);
					expect(store.loadMetadata('a-setting')).to.equal('kept');
					store.close();
				});

				it('refuses one that was bound to another place', async () => {
					const { file, kept } = wallet();
					const copy = copyWallet(file, path.join(s.dir(), 'regtest.db'));
					const store = SqliteStorage.openFinalWallet(copy, kept.binding, {});
					expect(store.signerAtStart).to.equal('bound');
					store.close();
					const before = bytes(copy);
					expect(
						await startOf(at, copy, kept.mnemonic, FLAGS)
					).to.be.instanceOf(Error);
					expect(bytes(copy)).to.deep.equal(before);
				});
			}
		}
	);
}
