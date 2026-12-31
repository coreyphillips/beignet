/**
 * The network of a final wallet is the record its sealed identity names. The
 * gate admits regtest alone: every other network is refused at each place
 * that asks, in the words it has always used. With the constant that only
 * tests flip, mainnet is admitted for generation 6, and nothing else is.
 */
import { expect } from 'chai';
import fs from 'fs';
import path from 'path';
import { mnemonicToSeedSync } from 'bip39';
import { networks } from 'bitcoinjs-lib';
import { BeignetNode } from '../../src/cli/beignet-node';
import { ElectrumBackend } from '../../src/lightning/chain/electrum-backend';
import { AUXILIARY_CHANNELS_API } from '../../src/lightning/channel/auxiliary-api';
import { getPublicKey } from '../../src/lightning/crypto/ecdh';
import { Network } from '../../src/lightning/invoice/types';
import {
	bip32RootFromSeed,
	deriveChannelKeys,
	deriveLightningKeys
} from '../../src/lightning/keys/wallet-keys';
import {
	bindFinalDaemonView,
	finalDaemonForNode
} from '../../src/lightning/storage/final-daemon-admission';
import { readyKeys } from '../../src/lightning/storage/final-opening-ready';
import {
	finalWalletIdentity,
	finishStagedDaemonWallet,
	type IFinalWalletBinding
} from '../../src/lightning/storage/final-wallet-format';
import { SqliteStorage } from '../../src/lightning/storage/sqlite-storage';
import { scratch } from './helpers/channel-type-pairs';
import {
	generateFinalGeneration,
	type FinalGeneration
} from './helpers/final-generation';
import {
	enterNetwork,
	FIXTURE_NETWORKS,
	records,
	type FixtureNetworkName
} from './helpers/final-network';
import { signatureRoundFixture } from './helpers/asset-splice-signature-round';

const GENERATIONS: readonly FinalGeneration[] = [1, 2, 3, 4, 5, 6];
type NetworkName = IFinalWalletBinding['network'];
const SHUT: readonly NetworkName[] = ['mainnet', 'testnet', 'signet'];

/** Each network's facts, written out: the engine's records have to agree. */
const FACTS: Record<
	NetworkName,
	{
		network: Network;
		coinType: number;
		chainHash: string;
		electrum: string;
		/** What its addresses are written with. */
		addresses: typeof networks.bitcoin;
		/** The easiest target of a header, in compact form; none where headers have no rule. */
		floor?: number;
		/** What an asset channel's way out may take of the wallet's coins, in sats. */
		caps?: { claim: number; payment: number; channel: number };
		/** The most sats a final channel holds under mainnet's rules. */
		most?: number;
		/** Whether a channel opens with an asset in it. */
		assetOpenings?: true;
	}
> = {
	regtest: {
		network: Network.REGTEST,
		coinType: 1,
		chainHash:
			'06226e46111a0b59caaf126043eb5bbf28c34f3a5e332a1fc7b2b73cf188910f',
		electrum: 'bitcoinRegtest',
		addresses: networks.regtest,
		floor: 0x207fffff,
		caps: { claim: 25_000, payment: 15_000, channel: 265_000 },
		most: 1_000_000,
		assetOpenings: true
	},
	mainnet: {
		network: Network.MAINNET,
		coinType: 0,
		chainHash:
			'6fe28c0ab6f1b372c1a6a246ae63f74f931e8365e15a089c68d6190000000000',
		electrum: 'bitcoin',
		addresses: networks.bitcoin,
		floor: 0x1711c6d0,
		caps: { claim: 25_000, payment: 15_000, channel: 265_000 },
		most: 1_000_000
	},
	testnet: {
		network: Network.TESTNET,
		coinType: 1,
		chainHash:
			'43497fd7f826957108f4a30fd9cec3aeba79972084e90ead01ea330900000000',
		electrum: 'bitcoinTestnet',
		addresses: networks.testnet
	},
	signet: {
		network: Network.SIGNET,
		coinType: 1,
		chainHash:
			'f61eee3b63a380a477a063af32b2bbc97c9ff9f01f2c4225e973988108000000',
		electrum: 'bitcoinSignet',
		addresses: networks.testnet
	}
};
const NAMES = Object.keys(FACTS) as NetworkName[];

/** A fresh regtest wallet's words and binding, the binding naming `network` instead. */
function walletNaming(
	generation: FinalGeneration,
	network: NetworkName
): {
	mnemonic: string;
	root: ReturnType<typeof bip32RootFromSeed>;
	binding: IFinalWalletBinding;
} {
	const { mnemonic, binding } = generateFinalGeneration(generation);
	const root = bip32RootFromSeed(mnemonicToSeedSync(mnemonic));
	return {
		mnemonic,
		root,
		binding: {
			...binding,
			network,
			nodeId: deriveLightningKeys(
				root,
				FACTS[network].coinType
			).nodePublicKey.toString('hex')
		}
	};
}

describe('The network of a final wallet', function () {
	this.timeout(60000);
	const s = scratch('final-network-');
	afterEach((): void => s.release());

	it("is one frozen record per network, with that network's own facts", (): void => {
		const { finalNetworkNamed } = records();
		for (const name of NAMES) {
			const record = finalNetworkNamed(name)!;
			const { chainHash, electrum, floor, caps, most, assetOpenings, ...same } =
				FACTS[name];
			expect(
				{ ...record, chainHash: record.chainHash.toString('hex') },
				name
			).to.deep.equal({
				...same,
				name,
				chainHash,
				electrumNetwork: electrum,
				...(floor && { headerFloor: floor }),
				...(caps && { assetFeeCaps: caps }),
				...(most && { channelCap: most }),
				...(assetOpenings && { directAssetOpenings: true })
			});
			expect(Object.isFrozen(record), name).to.equal(true);
		}
		for (const name of ['bitcoin', 'Regtest', '', undefined])
			expect(finalNetworkNamed(name), String(name)).to.equal(undefined);
	});

	it('caps a channel under the rules of mainnet alone, and never keeps one from shrinking', (): void => {
		const { finalCapacityRefusal, finalChannelRoom, finalNetworkNamed } =
			records();
		const stores = (name: FixtureNetworkName): SqliteStorage[] =>
			[0, 1].map((n): SqliteStorage => {
				const { binding } = generateFinalGeneration(6, finalNetworkNamed(name));
				const file = path.join(s.dir(), `${n}.db`);
				const store = SqliteStorage.createFinalWallet(file, binding);
				s.closing((): void => store.close());
				return store;
			});
		const undo = enterNetwork('mainnet');
		try {
			const [mainnet] = stores('mainnet');
			const [free, held] = stores('regtest');
			records().turnOnMainnetRules(held);
			const refused = (sats: bigint): string =>
				`A final channel holds at most 1000000 sats, and this one would hold ${sats}`;
			const cases: [capacity: bigint, now: bigint, refusal: boolean][] = [
				[1n, 0n, false],
				[1_000_000n, 0n, false],
				[1_000_001n, 0n, true],
				[1_000_000n, 999_999n, false],
				[1_000_001n, 1_000_000n, true],
				// One that holds more already.
				[1_100_000n, 1_200_000n, false],
				[1_200_000n, 1_200_000n, false],
				[1_200_001n, 1_200_000n, true]
			];
			for (const [capacity, now, refusal] of cases) {
				const at = `${capacity} from ${now}`;
				for (const store of [mainnet, held])
					expect(finalCapacityRefusal(store, capacity, now), at).to.equal(
						refusal ? refused(capacity) : null
					);
				expect(finalCapacityRefusal(free, capacity, now), at).to.equal(null);
			}
			expect(finalCapacityRefusal(mainnet, 1_000_001n)).to.equal(
				refused(1_000_001n)
			);
			for (const store of [mainnet, held])
				expect(
					[0n, 1n, 999_999n, 1_000_000n, 1_200_000n].map((now) =>
						finalChannelRoom(store, now)
					)
				).to.deep.equal([1_000_000n, 999_999n, 1n, 0n, 0n]);
			expect(finalChannelRoom(free, 1n)).to.equal(undefined);
		} finally {
			undo();
		}
	});

	it('asks whoever makes a wallet to accept the loss everywhere but on regtest', (): void => {
		const { asksForConsent, finalNetworkNamed } = records();
		expect(
			NAMES.filter((name): boolean => asksForConsent(finalNetworkNamed(name)!))
		).to.deep.equal(SHUT);
	});

	it('marks a view of a store like the store, and one of an ordinary store with nothing', (): void => {
		const { finalNetworkOf, markFinalView, turnOnMainnetRules } = records();
		const { underMainnetRules } = records();
		const [free, held] = [0, 1].map((n): SqliteStorage => {
			const { binding } = generateFinalGeneration(6);
			const file = path.join(s.dir(), `${n}.db`);
			const store = SqliteStorage.createFinalWallet(file, binding);
			s.closing((): void => store.close());
			return store;
		});
		turnOnMainnetRules(held);
		const ordinary = new SqliteStorage(':memory:');
		s.closing((): void => ordinary.close());
		const views = [free, held, ordinary].map((store): object => {
			const view = {};
			markFinalView(store, view);
			return view;
		});
		const undo = enterNetwork('mainnet');
		try {
			expect(finalNetworkOf(views[0]).name).to.equal('regtest');
			expect(finalNetworkOf(views[1]).name).to.equal('regtest');
			expect(views.slice(0, 2).map(underMainnetRules)).to.deep.equal([
				false,
				true
			]);
			expect((): unknown => finalNetworkOf(views[2])).to.throw(
				'No final wallet identity names a network here'
			);
		} finally {
			undo();
		}
	});

	it('gives keys under its own coin type only', (): void => {
		const {
			finalChannelKeys,
			finalNetworkNamed,
			finalNodeKeys,
			finalNodeKeysFromSeed
		} = records();
		const seed = Buffer.alloc(64, 21);
		const root = bip32RootFromSeed(seed);
		for (const name of NAMES) {
			const { coinType } = FACTS[name];
			const record = finalNetworkNamed(name)!;
			expect(finalNodeKeys(record, root), name).to.deep.equal(
				deriveLightningKeys(root, coinType)
			);
			expect(finalNodeKeysFromSeed(record, seed), name).to.deep.equal(
				deriveLightningKeys(root, coinType)
			);
			for (const index of [0, 1, 7])
				expect(
					finalChannelKeys(record, root, index),
					`${name} ${index}`
				).to.deep.equal(deriveChannelKeys(root, coinType, index));
		}
	});

	it("is the one the wallet's file seals, on its store and on its signer", (): void => {
		const { finalNetworkNamed, finalNetworkOf } = records();
		const undo = enterNetwork('mainnet');
		try {
			for (const name of ['regtest', 'mainnet'] as const) {
				const file = path.join(s.dir(), 'wallet.db');
				const { binding } = generateFinalGeneration(6, finalNetworkNamed(name));
				SqliteStorage.createFinalWallet(file, binding).close();
				for (const other of NAMES)
					if (other !== name)
						expect(
							(): unknown =>
								SqliteStorage.openFinalWallet(file, {
									...binding,
									network: other
								}),
							`${name} opened as ${other}`
						).to.throw();
				const store = SqliteStorage.openFinalWallet(file, binding);
				try {
					expect(finalNetworkOf(store).name).to.equal(name);
					const signer = (
						store as unknown as { requireOpeningAuthority(): object }
					).requireOpeningAuthority();
					expect(finalNetworkOf(signer).name).to.equal(name);
				} finally {
					store.close();
				}
			}
			// With two networks admitted, a holder that names none has no answer.
			for (const nameless of [undefined, {}])
				expect((): unknown => finalNetworkOf(nameless)).to.throw(
					'No final wallet identity names a network here'
				);
		} finally {
			undo();
		}
		expect(finalNetworkOf({}).name).to.equal('regtest');
	});

	it('is what a splice has to name, not another network that is open too', (): void => {
		const { s: splice, f } = signatureRoundFixture(s.dir(), false, 6);
		s.closing((): void => f.devices.forEach((d): void => d.store.close()));
		const { store, party } = f.devices[0];
		const sign = (name: FixtureNetworkName): unknown => {
			const { chainHash } = FIXTURE_NETWORKS[name];
			const layout = { ...splice.layout, chainHash };
			const [verified] = splice.verify(layout);
			return store.assetSpliceSignatureRound(party.root, layout, verified, 2);
		};
		expect((): unknown => sign('mainnet')).to.throw(
			'Invalid asset splice negotiation terms'
		);
		const undo = enterNetwork('mainnet');
		try {
			expect((): unknown => sign('mainnet')).to.throw(
				'Asset splice names another network than its wallet'
			);
			expect(sign('regtest')).to.be.an('object');
		} finally {
			undo();
		}
	});
});

describe('The gate of final wallets', function () {
	this.timeout(60000);
	const s = scratch('final-gate-');
	afterEach((): void => s.release());

	for (const name of SHUT) {
		it(`refuses to make or open a wallet on ${name}`, (): void => {
			for (const generation of GENERATIONS.slice(1)) {
				const { binding } = walletNaming(generation, name);
				const file = path.join(s.dir(), 'wallet.db');
				for (const make of [
					finalWalletIdentity,
					SqliteStorage.createFinalWallet,
					SqliteStorage.openFinalWallet,
					finishStagedDaemonWallet
				])
					expect(
						(): unknown => make.call(SqliteStorage, file, binding),
						`generation ${generation}`
					).to.throw('This final wallet generation requires regtest');
				expect(fs.readdirSync(path.dirname(file))).to.deep.equal([]);
			}
		});

		it(`never lets a generation 1 wallet that names ${name} run`, (): void => {
			const { binding, root } = walletNaming(1, name);
			const file = path.join(s.dir(), 'wallet.db');
			// Its identity check has always let generation 1 name any network.
			const store = SqliteStorage.createFinalWallet(file, binding);
			s.closing((): void => store.close());
			for (const run of [
				(): void => store.assertFinalDaemonIdentity(binding.nodeId),
				(): void =>
					bindFinalDaemonView(
						store,
						root,
						{ resolveFinalOpeningInputs: (): undefined => undefined } as never,
						{} as never
					)
			])
				expect(run).to.throw(
					'Expected the enrolled regtest final wallet identity'
				);
			expect((): unknown =>
				readyKeys(
					root,
					{ session: { channelKeyIndex: 1 } } as never,
					finalWalletIdentity(file, binding)
				)
			).to.throw('Readiness requires the enrolled regtest wallet');
			expect((): unknown =>
				finishStagedDaemonWallet(path.join(s.dir(), 'other.db'), binding)
			).to.throw('Expected a regtest wallet');
		});

		it(`refuses a daemon, a node and an Electrum server on ${name}`, async (): Promise<void> => {
			const dataDir = s.dir();
			let refusal: unknown;
			try {
				await (
					await BeignetNode.create({
						network: name,
						finalTaprootWallet: true,
						assetConversion: true,
						dataDir,
						electrumHost: '127.0.0.1',
						electrumPort: 65529,
						electrumTls: false,
						autoBootstrap: false,
						autoReconnect: false,
						logLevel: 'silent'
					})
				).destroy();
			} catch (error) {
				refusal = error;
			}
			expect(String(refusal)).to.contain(
				'Final wallet requires regtest, encrypted local SQLite and full database backup'
			);
			expect(fs.readdirSync(dataDir)).to.deep.equal([]);

			const { mnemonic, binding } = generateFinalGeneration(6);
			const root = bip32RootFromSeed(mnemonicToSeedSync(mnemonic));
			const store = SqliteStorage.createFinalWallet(
				path.join(s.dir(), 'wallet.db'),
				binding
			);
			s.closing((): void => store.close());
			const fundingProvider = {
				resolveFinalOpeningInputs: (): undefined => undefined
			} as never;
			const chainBackend = {} as never;
			bindFinalDaemonView(store, root, fundingProvider, chainBackend);
			const { nodePrivateKey } = deriveLightningKeys(root, 1);
			expect(getPublicKey(nodePrivateKey).toString('hex')).to.equal(
				binding.nodeId
			);
			const admit = (network: Network): unknown =>
				finalDaemonForNode({
					storage: store,
					network,
					nodePrivateKey,
					fundingProvider,
					chainBackend
				} as never);
			expect(admit(Network.REGTEST)).to.be.an('object');
			expect((): unknown => admit(FACTS[name].network)).to.throw(
				'Final wallet runtime identity mismatch'
			);

			// Only mainnet's headers have a rule, and only with the gate open.
			const prove = (): Promise<string> =>
				new ElectrumBackend({
					electrumNetwork: FACTS[name].electrum,
					getBlockHeader: (): object => ({ height: 1, hash: '', hex: '' })
				} as never)
					.getAssetSpliceInclusion('00'.repeat(32), 1)
					.then(String, (error: Error): string => error.message);
			const shut = 'Asset splice inclusion requires a regtest backend';
			expect(await prove()).to.equal(shut);
			const undo = enterNetwork('mainnet');
			try {
				expect(await prove()).to.equal(
					name === 'mainnet' ? 'Invalid asset splice block header' : shut
				);
			} finally {
				undo();
			}
		});
	}

	it('refuses a name that is no network', (): void => {
		for (const generation of GENERATIONS)
			expect(
				(): unknown =>
					finalWalletIdentity('wallet.db', {
						...walletNaming(generation, 'regtest').binding,
						network: 'bitcoin' as never
					}),
				`generation ${generation}`
			).to.throw('Invalid final wallet network');
	});

	it('is named to a host only while it is open', (): void => {
		const named = (): boolean =>
			AUXILIARY_CHANNELS_API.surfaces.includes('mainnetFinalWallets:v1');
		const others = (): string[] =>
			AUXILIARY_CHANNELS_API.surfaces.filter(
				(name): boolean => name !== 'mainnetFinalWallets:v1'
			);
		const shut = others();
		expect(named()).to.equal(false);
		const undo = enterNetwork('mainnet');
		try {
			expect(named()).to.equal(true);
			expect(others()).to.deep.equal(shut);
			expect(Object.isFrozen(AUXILIARY_CHANNELS_API.surfaces)).to.equal(true);
		} finally {
			undo();
		}
		expect(named()).to.equal(false);
	});

	it('admits mainnet for generation 6 alone once the constant is on, and testnet and signet never', (): void => {
		const { admitsFinalNetwork, finalNetworkNamed, isFinalChainHash } =
			records();
		const admitted = (): string[] =>
			GENERATIONS.flatMap((generation): string[] =>
				NAMES.filter((name): boolean =>
					admitsFinalNetwork(generation, name)
				).map((name): string => `${generation} ${name}`)
			);
		const hashes = (): string[] =>
			NAMES.filter((name): boolean =>
				isFinalChainHash(finalNetworkNamed(name)!.chainHash)
			);
		const regtest = GENERATIONS.map(
			(generation): string => `${generation} regtest`
		);
		expect(admitted()).to.deep.equal(regtest);
		expect(hashes()).to.deep.equal(['regtest']);
		const undo = enterNetwork('mainnet');
		try {
			expect(admitted()).to.deep.equal([...regtest, '6 mainnet']);
			expect(hashes()).to.deep.equal(['regtest', 'mainnet']);
			for (const [generation, name] of [
				[5, 'mainnet'],
				[6, 'testnet'],
				[6, 'signet']
			] as const) {
				const { binding } = walletNaming(generation, name);
				expect(
					(): unknown =>
						SqliteStorage.createFinalWallet(
							path.join(s.dir(), 'wallet.db'),
							binding
						),
					`${generation} ${name}`
				).to.throw('This final wallet generation requires regtest');
			}
		} finally {
			undo();
		}
		expect(admitted()).to.deep.equal(regtest);
	});
});
