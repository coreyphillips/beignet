/**
 * `mainnetRulesOnRegtest`, the option that runs a regtest wallet under
 * mainnet's rules for tests. It is the choice of one wallet, for one run: its
 * store and its chain backend both know it, nothing is written down, and no
 * other wallet of the process is touched. Every other network refuses it.
 *
 * No case here may start a node on another network, not even if the refusal it
 * tests were gone: such a node dials public servers. So the refusals of a
 * daemon are asked for final wallets only, which the shut gate refuses too.
 */
import { expect } from 'chai';
import fs from 'fs';
import path from 'path';
import { mnemonicToSeedSync } from 'bip39';
import { BeignetNode } from '../../src/cli/beignet-node';
import { resolveConfig } from '../../src/cli/config';
import { startDaemon } from '../../src/cli/daemon';
import { daemonOptions } from '../../src/cli/daemon-options';
import {
	EXTENSION_API_VERSION,
	ExtensionHost,
	type IBeignetExtension,
	type IExtensionAttachment
} from '../../src/cli/extension';
import type { BeignetConfig } from '../../src/cli/types';
import { leastClaimedOutput } from '../../src/lightning/chain';
import { Network } from '../../src/lightning/invoice/types';
import { bip32RootFromSeed } from '../../src/lightning/keys/wallet-keys';
import { bindFinalDaemonView } from '../../src/lightning/storage/final-daemon-admission';
import {
	finalNetworkNamed,
	finalNetworkOf,
	turnOnMainnetRules,
	underMainnetRules
} from '../../src/lightning/storage/final-wallet-network';
import { SqliteStorage } from '../../src/lightning/storage/sqlite-storage';
import { scratch } from '../lightning/helpers/channel-type-pairs';
import { generateFinalGeneration } from '../lightning/helpers/final-generation';
import { enterNetwork } from '../lightning/helpers/final-network';

type Options = Parameters<typeof BeignetNode.create>[0];
const REFUSED = 'mainnetRulesOnRegtest requires a final wallet on regtest';

const offline = {
	network: 'regtest' as const,
	electrumHost: '127.0.0.1',
	electrumPort: 65529,
	electrumTls: false,
	autoBootstrap: false,
	autoReconnect: false,
	logLevel: 'silent' as const
};
const wallet = { ...offline, finalTaprootWallet: true, assetConversion: true };

/** The store as opened, the node's view of it and the chain backend. */
function holdersOf(node: BeignetNode): Record<string, object> {
	const inner = node as unknown as {
		storage: object;
		_nodeStorageView: object;
		node: { chainWatcher: { backend: object } };
	};
	return {
		store: inner.storage,
		view: inner._nodeStorageView,
		backend: inner.node.chainWatcher.backend
	};
}
const rulesOf = (node: BeignetNode): Record<string, boolean> =>
	Object.fromEntries(
		Object.entries(holdersOf(node)).map(([name, holder]): [string, boolean] => [
			name,
			underMainnetRules(holder)
		])
	);
const everywhere = (on: boolean): Record<string, boolean> => ({
	store: on,
	view: on,
	backend: on
});

/** The least of an own output that comes back, at 40 sat/vB: under the rules, and at the 10 sat/vB of a wallet without them. */
const P2WPKH = Buffer.from('0014' + 'ab'.repeat(20), 'hex');
const LIVE = 50_400;
const PLAIN = 1_554;

/** An extension that notes the network and the rules its context names, and what comes back by its storage. */
const reader = (told: unknown[]): IBeignetExtension => ({
	id: 'host',
	version: '1.0.0',
	api: EXTENSION_API_VERSION,
	attach: ({ network, mainnetRules, storage }): IExtensionAttachment => {
		let least: unknown;
		try {
			least = leastClaimedOutput(storage, P2WPKH, true, 40);
		} catch (error) {
			least = (error as Error).message;
		}
		told.push([network, mainnetRules, least]);
		return {};
	}
});
const NOBODYS = 'No final wallet identity names a network here';

describe('mainnetRulesOnRegtest', function () {
	this.timeout(60000);
	const s = scratch('mainnet-rules-');
	const nodes: BeignetNode[] = [];
	const open = async (options: Partial<Options>): Promise<BeignetNode> => {
		const node = await BeignetNode.create({ ...wallet, ...options });
		nodes.push(node);
		return node;
	};
	afterEach(async (): Promise<void> => {
		for (const node of nodes.splice(0)) await node.destroy();
		s.release();
	});

	it('is known to the store, its view and the chain backend, of that wallet and for that run only', async (): Promise<void> => {
		const dataDir = s.dir();
		const under = await open({ dataDir, mainnetRulesOnRegtest: true });
		expect(rulesOf(under)).to.deep.equal(everywhere(true));
		for (const [name, holder] of Object.entries(holdersOf(under)))
			expect(finalNetworkOf(holder).name, name).to.equal('regtest');

		// Another wallet of the same process, started without the option.
		const other = await open({ dataDir: s.dir() });
		expect(rulesOf(other)).to.deep.equal(everywhere(false));

		const mnemonic = under.getMnemonic();
		await nodes.shift()!.destroy();
		for (const [option, on] of [
			[undefined, false],
			[true, true],
			[false, false]
		] as const) {
			const again = await open({
				dataDir,
				mnemonic,
				...(option !== undefined && { mainnetRulesOnRegtest: option })
			});
			expect(rulesOf(again), String(option)).to.deep.equal(everywhere(on));
			await nodes.pop()!.destroy();
		}
	});

	it('is what an extension hears from canProveBlocks, already in bind, beside the network and ID of the node', async (): Promise<void> => {
		for (const on of [false, true]) {
			const heard: unknown[] = [];
			const node = await open({
				dataDir: s.dir(),
				...(on && { mainnetRulesOnRegtest: true }),
				extensions: [
					{
						id: 'host',
						version: '1.0.0',
						api: EXTENSION_API_VERSION,
						attach: (): IExtensionAttachment => ({
							bind: (bound): void => {
								const { network, nodeId } = bound.getNodeInfo();
								heard.push([bound.canProveBlocks(), network, nodeId]);
							}
						})
					}
				]
			});
			const { nodeId } = await node.getInfo();
			expect(nodeId).to.match(/^0[23][0-9a-f]{64}$/);
			expect(heard).to.deep.equal([[on, Network.REGTEST, nodeId]]);
		}
	});

	const ordinary = {
		finalTaprootWallet: undefined,
		assetConversion: undefined
	};
	for (const [label, options, on, least] of [
		[
			'a final wallet started with it',
			{ mainnetRulesOnRegtest: true },
			true,
			LIVE
		],
		['a final wallet started without it', {}, false, PLAIN],
		['an ordinary wallet', ordinary, false, PLAIN]
	] as const)
		it(`is ${on} in the context of an extension of ${label}, whose storage says the same`, async (): Promise<void> => {
			const told: unknown[] = [];
			await open({
				dataDir: s.dir(),
				...options,
				extensions: [reader(told)]
			});
			expect(told).to.deep.equal([['regtest', on, least]]);
		});

	it('is not asked of an ordinary wallet, which starts also once the gate admits mainnet', async (): Promise<void> => {
		const told: unknown[] = [];
		const shut = enterNetwork('mainnet');
		try {
			await open({
				dataDir: s.dir(),
				...ordinary,
				extensions: [reader(told)]
			});
		} finally {
			shut();
		}
		expect(told).to.deep.equal([['regtest', false, NOBODYS]]);
	});

	it('comes from the config file, and from no flag or variable, to the wallet of a started daemon', async (): Promise<void> => {
		const home = s.dir();
		const was = process.env.HOME;
		const variable = 'BEIGNET_MAINNET_RULES_ON_REGTEST';
		fs.mkdirSync(path.join(home, '.beignet'));
		const save = (over: object): void =>
			fs.writeFileSync(
				path.join(home, '.beignet', 'config.json'),
				JSON.stringify({ ...wallet, dataDir: path.join(home, 'data'), ...over })
			);
		process.env.HOME = home;
		process.env[variable] = 'true';
		try {
			save({});
			expect(
				resolveConfig({ mainnetRulesOnRegtest: true } as BeignetConfig)
					.mainnetRulesOnRegtest
			).to.equal(undefined);
			save({ mainnetRulesOnRegtest: true });
			const config = resolveConfig({});
			expect(config.mainnetRulesOnRegtest).to.equal(true);
			const daemon = await startDaemon({
				...daemonOptions(config, 0),
				rapidGossipSync: false,
				autoGossipSync: false
			});
			try {
				expect(rulesOf(daemon.node)).to.deep.equal(everywhere(true));
			} finally {
				await daemon.stop();
			}
		} finally {
			delete process.env[variable];
			if (was === undefined) delete process.env.HOME;
			else process.env.HOME = was;
		}
	});

	it('is refused before anything is made: off regtest, without a final wallet, and when it is no boolean', async (): Promise<void> => {
		for (const [label, over] of Object.entries({
			mainnet: { network: 'mainnet' },
			testnet: { network: 'testnet' },
			signet: { network: 'signet' },
			'an ordinary wallet': {
				finalTaprootWallet: undefined,
				assetConversion: undefined
			},
			'finalTaprootWallet false': {
				finalTaprootWallet: false,
				assetConversion: false
			},
			'a text': { mainnetRulesOnRegtest: 'true' },
			'a number': { mainnetRulesOnRegtest: 1 },
			null: { mainnetRulesOnRegtest: null }
		})) {
			const dataDir = path.join(s.dir(), 'data');
			let refusal: { code?: string; message?: string } = {};
			try {
				await open({
					dataDir,
					mainnetRulesOnRegtest: true,
					...over
				} as unknown as Options);
			} catch (error) {
				refusal = error as typeof refusal;
			}
			expect(refusal.message, label).to.equal(REFUSED);
			expect(refusal.code, label).to.equal('INVALID_PARAMS');
			expect(fs.existsSync(dataDir), label).to.equal(false);
		}
	});
});

describe('The rules a final wallet runs under', function () {
	this.timeout(60000);
	const s = scratch('final-rules-');
	afterEach((): void => s.release());

	/** A wallet's store and its chain backend, bound as a daemon binds them. */
	function bound(
		network: string,
		turnedOn = false
	): Record<'store' | 'backend', object> {
		const { mnemonic, binding } = generateFinalGeneration(
			6,
			finalNetworkNamed(network)
		);
		const store = SqliteStorage.createFinalWallet(
			path.join(s.dir(), 'wallet.db'),
			binding
		);
		s.closing((): void => store.close());
		if (turnedOn) turnOnMainnetRules(store);
		const backend = {};
		bindFinalDaemonView(
			store,
			bip32RootFromSeed(mnemonicToSeedSync(mnemonic)),
			{ resolveFinalOpeningInputs: (): undefined => undefined } as never,
			backend as never
		);
		return { store, backend };
	}

	it("are mainnet's on mainnet, and on regtest only where a test turned them on", (): void => {
		s.closing(enterNetwork('mainnet'));
		for (const [network, turnedOn, on] of [
			['mainnet', false, true],
			['regtest', false, false],
			['regtest', true, true]
		] as const) {
			const holders = bound(network, turnedOn);
			for (const [name, holder] of Object.entries(holders)) {
				const label = `${network} ${turnedOn} ${name}`;
				expect(underMainnetRules(holder), label).to.equal(on);
				expect(finalNetworkOf(holder).name, label).to.equal(network);
				if (network === 'mainnet')
					expect((): void => turnOnMainnetRules(holder), label).to.throw(
						'Only a regtest wallet can turn on the rules of mainnet'
					);
			}
		}
		// With two networks admitted, a holder that names none has no answer.
		for (const ask of [
			(): unknown => underMainnetRules(),
			(): unknown => underMainnetRules({}),
			(): void => turnOnMainnetRules({})
		])
			expect(ask).to.throw('No final wallet identity names a network here');
	});

	it('are told to the extensions of a mainnet wallet, and an ordinary one there is told false', async (): Promise<void> => {
		s.closing(enterNetwork('mainnet'));
		/** Only the step that attaches, over the wallet's store: no node and no wallet starts. */
		const attached = async (
			storage: object,
			options: Partial<Options>
		): Promise<unknown[]> => {
			const told: unknown[] = [];
			const node = Object.assign(
				Object.create(BeignetNode.prototype) as {
					_attachExtensions(): Promise<void>;
				},
				{
					networkName: 'mainnet',
					storage,
					wallet: {},
					_bootOpts: options,
					_extensionHost: new ExtensionHost([reader(told)], {
						engineVersion: '9.9.9',
						log: (): void => undefined
					})
				}
			);
			await node._attachExtensions();
			return told;
		};
		expect(
			await attached(bound('mainnet').store, {
				finalTaprootWallet: true,
				assetConversion: true
			})
		).to.deep.equal([['mainnet', true, LIVE]]);
		const store = new SqliteStorage(':memory:');
		store.open();
		s.closing((): void => store.close());
		expect(await attached(store, {})).to.deep.equal([
			['mainnet', false, NOBODYS]
		]);
	});

	it("are regtest's for a test's double, which has no identity, until it turns them on", (): void => {
		expect(underMainnetRules()).to.equal(false);
		const double = {};
		expect(underMainnetRules(double)).to.equal(false);
		turnOnMainnetRules(double);
		expect(underMainnetRules(double)).to.equal(true);
	});
});
