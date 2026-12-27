/**
 * A daemon over a final wallet that holds an asset, started without the
 * extension that runs it (#2403): it refuses as it does for an ordinary
 * wallet (extensions-auxiliary.test.ts), with the same code and words, and
 * the same directory starts once the extension is there. Which wallets are
 * refused is tests/lightning/final-provider-required.test.ts.
 *
 * Chainless: an unreachable Electrum.
 */
import { expect } from 'chai';
import { mnemonicToSeedSync } from 'bip39';
import { join } from 'path';
import {
	BeignetNode,
	type BeignetNodeOptions
} from '../../src/cli/beignet-node';
import { startDaemon, type IStartedDaemon } from '../../src/cli/daemon';
import { BeignetError } from '../../src/cli/errors';
import {
	EXTENSION_API_VERSION,
	type IBeignetExtension,
	type IExtensionAttachment
} from '../../src/cli/extension';
import type { IAuxiliaryDualFunding } from '../../src/lightning/channel/asset-opening-provider';
import { bip32RootFromSeed } from '../../src/lightning/keys/wallet-keys';
import { SqliteStorage } from '../../src/lightning/storage/sqlite-storage';
import { WalletFundingProvider } from '../../src/lightning/wallet/wallet-funding-provider';
import { completeRecoveryHost } from '../lightning/helpers/asset-conversion-node';
import { setupAssetSpliceProofs } from '../lightning/helpers/asset-splice-proof-release';
import { withAssetOpens } from '../lightning/helpers/auxiliary-nodes';
import { referenceProvider } from '../lightning/helpers/auxiliary-pair';
import { scratch } from '../lightning/helpers/channel-type-pairs';
import {
	assetHtlcAdd,
	type ITypeDevice
} from '../lightning/helpers/channel-type-record';
import { diffDumps, dumpDb } from '../lightning/helpers/conversion-restore';
import { plantConversionEvent } from '../lightning/helpers/conversion-signing';
import { generateFinalGeneration } from '../lightning/helpers/final-generation';
import { boundParticipant } from '../lightning/helpers/final-opening-signing';

const extension = (attach: () => IExtensionAttachment): IBeignetExtension => ({
	id: 'assets',
	version: '1.0.0',
	api: EXTENSION_API_VERSION,
	attach
});

/** What a wallet host that declares payments has beside the rest. */
const PAYMENTS: Partial<IAuxiliaryDualFunding> = {
	assetSplicePaymentsVersion: 1,
	checkAssetUpdate: (): undefined => undefined,
	retireHtlcPayout: (): undefined => undefined
};

/** The extension that runs the wallet's asset channels. */
const running = (
	payments: Partial<IAuxiliaryDualFunding> = {}
): IBeignetExtension =>
	extension(
		(): IExtensionAttachment => ({
			auxiliaryChannels: {
				provider: referenceProvider(),
				resolveIncoming: (): undefined => undefined,
				dualFunding: { ...completeRecoveryHost(), ...payments }
			}
		})
	);

/** The refusal of a start; one that is not refused is stopped again. */
const refusalOf = async (
	start: Promise<BeignetNode | IStartedDaemon>
): Promise<BeignetError> => {
	let started: BeignetNode | IStartedDaemon;
	try {
		started = await start;
	} catch (error) {
		expect(error).to.be.instanceOf(BeignetError);
		return error as BeignetError;
	}
	await ('stop' in started ? started.stop() : started.destroy());
	throw new Error('the start was not refused');
};

describe('A daemon over a final wallet that holds an asset, without its extension (#2403)', function () {
	this.timeout(60000);
	withAssetOpens();
	const s = scratch('final-provider-daemon-');
	const renew = WalletFundingProvider.prototype.renewFinalOpeningPledges;
	let renewed: number;
	beforeEach((): void => {
		renewed = 0;
		WalletFundingProvider.prototype.renewFinalOpeningPledges =
			function (): ReturnType<typeof renew> {
				renewed++;
				return renew.call(this);
			};
	});
	afterEach((): void => {
		WalletFundingProvider.prototype.renewFinalOpeningPledges = renew;
		s.release();
	});

	interface IWallet {
		/** The channel that holds an asset. */
		id: string;
		options: BeignetNodeOptions;
		/** `use` over the wallet's store, open only meanwhile. */
		open<T>(use: (store: SqliteStorage) => T): T;
	}

	/** A daemon's directory whose wallet has one asset channel, with or without a payment in flight. */
	async function wallet(paying = false): Promise<IWallet> {
		const dataDir = s.dir();
		const file = join(dataDir, 'regtest.db');
		const { mnemonic, binding } = generateFinalGeneration(6);
		const seed = mnemonicToSeedSync(mnemonic);
		const w = setupAssetSpliceProofs(s.dir(), undefined, 6, {
			device: {
				party: boundParticipant(bip32RootFromSeed(seed), 1, binding),
				seed,
				mnemonic,
				file,
				store: SqliteStorage.createFinalWallet(file, binding)
			},
			keyIndex: 1
		});
		w.fundOpening();
		if (paying)
			await assetHtlcAdd(
				w.devices.map(
					({ store, party }): ITypeDevice => ({ store, root: party.root })
				),
				w.id,
				{ payment: true }
			);
		for (const { store } of w.devices) store.close();
		return {
			id: w.id,
			options: {
				network: 'regtest',
				finalTaprootWallet: true,
				assetConversion: true,
				dataDir,
				mnemonic,
				electrumHost: '127.0.0.1',
				electrumPort: 65529,
				electrumTls: false,
				autoBootstrap: false,
				autoReconnect: false,
				logLevel: 'silent'
			},
			open: <T>(use: (store: SqliteStorage) => T): T => {
				const store = SqliteStorage.openFinalWallet(file, binding);
				try {
					return use(store);
				} finally {
					store.close();
				}
			}
		};
	}

	const begin = (
		w: IWallet,
		...extensions: IBeignetExtension[]
	): Promise<BeignetNode> => BeignetNode.create({ ...w.options, extensions });

	it('is refused with the code and the words of an ordinary wallet, and names the channel; no row is changed; it starts with the extension', async (): Promise<void> => {
		const w = await wallet();
		const before = w.open(dumpDb);
		const refusal = await refusalOf(begin(w));
		expect(refusal.code).to.equal('ASSET_PROVIDER_REQUIRED');
		expect(refusal.message).to.equal(
			'This wallet has 1 asset channel and no extension attached to it ' +
				'can run them, so it was not started and nothing was changed. ' +
				'Start it with the extension that opened them.'
		);
		expect(refusal.details).to.deep.equal({ channelIds: [w.id] });
		expect(renewed, 'coins renewed').to.equal(0);
		expect(diffDumps(before, w.open(dumpDb))).to.deep.equal({
			content: [],
			rowids: []
		});

		const node = await begin(w, running());
		expect(renewed).to.equal(1);
		expect(node.extensionHost!.describe()[0].state).to.not.equal('failed');
		await node.destroy();
	});

	it('names the extension that failed, and why; no channel row and no coin is touched', async (): Promise<void> => {
		const w = await wallet();
		const before = w.open(dumpDb);
		const refusal = await refusalOf(
			begin(
				w,
				extension((): never => {
					throw new Error('the asset service is down');
				})
			)
		);
		expect(refusal.code).to.equal('ASSET_PROVIDER_REQUIRED');
		expect(refusal.message).to.match(
			/^This wallet has 1 asset channel and no extension .* Start it with the extension that opened them\. Extension "assets" failed: attach: the asset service is down\.$/
		);
		expect(renewed, 'coins renewed').to.equal(0);
		// An extension is attached to the on-chain wallet, which keeps its own.
		const changed = diffDumps(before, w.open(dumpDb)).content.filter(
			(row): boolean => !row.includes('wallet_data')
		);
		expect(changed).to.deep.equal([]);
	});

	it('is refused beside an extension that has no wallet host', async (): Promise<void> => {
		const refusal = await refusalOf(
			begin(
				await wallet(),
				extension(
					(): IExtensionAttachment => ({
						auxiliaryChannels: {
							provider: referenceProvider(),
							resolveIncoming: (): undefined => undefined
						}
					})
				)
			)
		);
		expect(refusal.code).to.equal('ASSET_PROVIDER_REQUIRED');
	});

	it('is refused beside an extension that does not declare payments while one is in flight, and says that this is why; it starts once they are declared', async (): Promise<void> => {
		const w = await wallet(true);
		const refusal = await refusalOf(begin(w, running()));
		expect(refusal.code).to.equal('ASSET_PROVIDER_REQUIRED');
		expect(refusal.message).to.equal(
			'This wallet has 1 asset channel with a payment in flight, and the ' +
				'extension attached to it does not declare payments ' +
				'(assetSplicePaymentsVersion), so nothing would bring such a ' +
				'payment to its end. It was not started and nothing was changed. ' +
				'Start it with an extension that declares payments again.'
		);
		expect(refusal.details).to.deep.equal({ channelIds: [w.id] });
		expect(renewed, 'coins renewed').to.equal(0);

		const node = await begin(w, running(PAYMENTS));
		await node.destroy();
	});

	it('names a channel that does not read, and why, and does not count it as an asset channel', async (): Promise<void> => {
		const w = await wallet();
		w.open((store): void =>
			plantConversionEvent(store, w.id, { kind: 'conversion-later' })
		);
		const refusal = await refusalOf(begin(w));
		expect(refusal.code).to.equal('ASSET_PROVIDER_REQUIRED');
		expect(refusal.message).to.equal(
			`The records of channel ${w.id} do not read (Invalid conversion ` +
				'exits), so whether this wallet holds an asset there is not known. ' +
				'It was not started and nothing was changed. Start it with the ' +
				'release that last ran it, and with the extension that opened its ' +
				'asset channels.'
		);
		expect(refusal.details).to.deep.equal({
			channelIds: [],
			unreadable: [{ channelId: w.id, reason: 'Invalid conversion exits' }]
		});
	});

	it('says why to whoever started the daemon, serves nothing meanwhile, and leaves the directory free', async (): Promise<void> => {
		const w = await wallet();
		const refusal = await refusalOf(
			startDaemon({ ...w.options, daemonPort: 0, apiToken: 'token' })
		);
		expect(refusal.toJSON()).to.deep.include({
			code: 'ASSET_PROVIDER_REQUIRED',
			details: { channelIds: [w.id] }
		});
		const daemon = await startDaemon({
			...w.options,
			daemonPort: 0,
			apiToken: 'token',
			extensions: [running()]
		});
		await daemon.stop();
	});
});
