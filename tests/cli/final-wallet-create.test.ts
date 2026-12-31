/**
 * Who may make a final wallet through `create()`, and the list of peers that
 * such a wallet opens plain final channels with when it runs under mainnet's
 * rules without an extension for asset channels.
 *
 * No case starts a node off regtest, not even if the refusal it tests were
 * gone: there `init` is replaced, and nothing is opened or dialled.
 */
import { expect } from 'chai';
import { generateMnemonic } from 'bip39';
import fs from 'fs';
import path from 'path';
import { BeignetNode } from '../../src/cli/beignet-node';
import { resolveConfig } from '../../src/cli/config';
import { startDaemon } from '../../src/cli/daemon';
import { daemonOptions } from '../../src/cli/daemon-options';
import type { BeignetConfig } from '../../src/cli/types';
import { noopLogger } from '../../src/logger';
import { Feature, type FeatureFlags } from '../../src/lightning/features';
import type { IFinalWalletBinding } from '../../src/lightning/storage/final-wallet-format';
import { scratch } from '../lightning/helpers/channel-type-pairs';
import { enterNetwork } from '../lightning/helpers/final-network';

type Options = NonNullable<Parameters<typeof BeignetNode.create>[0]>;

const offline = {
	electrumHost: '127.0.0.1',
	electrumPort: 65529,
	electrumTls: false,
	autoBootstrap: false,
	autoReconnect: false,
	logLevel: 'silent' as const
};
const wallet = {
	...offline,
	network: 'regtest' as const,
	finalTaprootWallet: true,
	assetConversion: true
};
/** What `init` says too (final-wallet-init-network.test.ts). */
const DEVICE_BOUND =
	"This wallet's channels live on this disk only. " +
	'Your recovery words bring back on-chain coins, never a channel. ' +
	'A copy of this folder cannot sign, close or claim. ' +
	'If the disk is lost while channels are open, their balance is lost unless the other side closes, and even then no tool collects it yet. ' +
	'Never copy, move or roll back this folder. ' +
	'Keep it online: never off for more than a few hours, and never while a payment is open. ' +
	'Keep a confirmed coin of 25,000 sats for fees. ' +
	'Such wallets are new: one final channel holds 1,000,000 sats at most. ' +
	'An ordinary channel has no such limit and is lost with the disk too.';
const ONLY_REGTEST =
	'Final wallet requires regtest, encrypted local SQLite and full database backup';

const refusalOf = async (
	making: Promise<BeignetNode>
): Promise<{ code: string; message: string }> => {
	try {
		await (await making).destroy();
	} catch (error) {
		return error as { code: string; message: string };
	}
	throw new Error('not refused');
};

describe('A final wallet that create() makes', function () {
	this.timeout(60000);
	const s = scratch('final-create-');
	const proto = BeignetNode.prototype as unknown as {
		init(options: Options): Promise<void>;
	};
	const { init } = proto;
	/** What each creation that was let through would have made, or undefined for a wallet that exists. */
	let letThrough: Array<IFinalWalletBinding | undefined>;
	beforeEach((): void => {
		letThrough = [];
		proto.init = async function (): Promise<void> {
			letThrough.push(
				(this as unknown as { generatedFinalBinding?: IFinalWalletBinding })
					.generatedFinalBinding
			);
		};
	});
	afterEach((): void => {
		proto.init = init;
		s.release();
	});
	const mainnet = { ...wallet, network: 'mainnet' as const };

	it('needs the word on mainnet, which is true and nothing else, and says what it stands for', async (): Promise<void> => {
		s.closing(enterNetwork('mainnet'));
		for (const word of [undefined, false, null, 1, 'true']) {
			const dataDir = path.join(s.dir(), 'data');
			const { code, message } = await refusalOf(
				BeignetNode.create({
					...mainnet,
					dataDir,
					...(word !== undefined && { acceptDeviceBoundChannels: word })
				} as Options)
			);
			expect([code, message], String(word)).to.deep.equal([
				'INVALID_PARAMS',
				'A final wallet on mainnet is made only with acceptDeviceBoundChannels: true, which accepts this. ' +
					DEVICE_BOUND
			]);
			expect(fs.existsSync(dataDir), String(word)).to.equal(false);
		}
		expect(letThrough).to.deep.equal([]);
	});

	it('is a mainnet wallet of generation 6 with the word, and is not asked for it again', async (): Promise<void> => {
		s.closing(enterNetwork('mainnet'));
		await BeignetNode.create({
			...mainnet,
			dataDir: s.dir(),
			acceptDeviceBoundChannels: true
		});
		expect(letThrough).to.have.length(1);
		expect(letThrough[0]).to.include({
			network: 'mainnet',
			assetConversion: true
		});
		await BeignetNode.create({
			...mainnet,
			dataDir: s.dir(),
			mnemonic: generateMnemonic()
		});
		expect(letThrough).to.have.length(2);
		expect(letThrough[1]).to.equal(undefined);
	});

	it('is of no other kind on mainnet, and of none while the gate is shut, whatever is accepted', async (): Promise<void> => {
		const kinds: Array<Partial<Options>> = [
			{ assetConversion: undefined },
			{ assetConversion: undefined, finalCommitmentUpdates: true },
			{ assetConversion: undefined, dualFundedAssets: true },
			{ assetConversion: undefined, assetSplice: true },
			{ assetConversion: undefined, assetSpliceRecovery: true }
		];
		const refused = async (kind: Partial<Options>): Promise<void> => {
			for (const network of ['mainnet', 'testnet', 'signet'] as const) {
				if (network === 'mainnet' && kind.assetConversion) continue;
				const dataDir = path.join(s.dir(), 'data');
				const { code, message } = await refusalOf(
					BeignetNode.create({
						...mainnet,
						...kind,
						network,
						dataDir,
						acceptDeviceBoundChannels: true
					})
				);
				const label = `${network} ${JSON.stringify(kind)}`;
				expect([code, message], label).to.deep.equal([
					'INVALID_PARAMS',
					ONLY_REGTEST
				]);
				expect(fs.existsSync(dataDir), label).to.equal(false);
			}
		};
		for (const kind of kinds) await refused(kind);
		const { code, message } = await refusalOf(
			BeignetNode.create({
				...mainnet,
				dataDir: s.dir(),
				acceptDeviceBoundChannels: true
			})
		);
		expect([code, message]).to.deep.equal(['INVALID_PARAMS', ONLY_REGTEST]);
		s.closing(enterNetwork('mainnet'));
		for (const kind of [...kinds, { assetConversion: true }])
			await refused(kind);
		expect(letThrough).to.deep.equal([]);
	});

	it('needs no word on regtest', async (): Promise<void> => {
		for (const acceptDeviceBoundChannels of [undefined, false, true])
			await BeignetNode.create({
				...wallet,
				dataDir: s.dir(),
				acceptDeviceBoundChannels
			});
		expect(letThrough).to.have.length(3);
		for (const binding of letThrough)
			expect(binding!.network).to.equal('regtest');
	});

	it('is never a wallet that exists: an ordinary one keeps its files, and a mnemonic alone makes nothing', async (): Promise<void> => {
		proto.init = init;
		const dataDir = s.dir();
		const mnemonic = generateMnemonic();
		const files = (): string[] =>
			fs
				.readdirSync(dataDir)
				.map(
					(name): string =>
						`${name} ${fs
							.readFileSync(path.join(dataDir, name))
							.toString('hex')}`
				);
		await refusalOf(BeignetNode.create({ ...wallet, dataDir, mnemonic }));
		expect(files().filter((f): boolean => f.includes('.db'))).to.deep.equal([]);

		const ordinary = await BeignetNode.create({
			...offline,
			network: 'regtest',
			dataDir,
			mnemonic
		});
		await ordinary.destroy();
		const before = files();
		expect(before.some((f): boolean => f.startsWith('regtest.db '))).to.equal(
			true
		);
		await refusalOf(BeignetNode.create({ ...wallet, dataDir, mnemonic }));
		expect(files()).to.deep.equal(before);
	});
});

describe('finalChannelPeers', function () {
	this.timeout(60000);
	const s = scratch('final-peers-');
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
	const peer = '02' + 'ab'.repeat(32);
	/** Whether the node tells its peers of plain final channels, by bit 81. */
	const tellsOfThem = (node: BeignetNode): boolean =>
		(
			node as unknown as { node: { localFeatures: FeatureFlags } }
		).node.localFeatures.hasFeature(Feature.OPTION_SIMPLE_TAPROOT);

	it('reaches the node, which tells of plain final channels only while it has an entry', async (): Promise<void> => {
		for (const [options, tells] of [
			[{ mainnetRulesOnRegtest: true }, false],
			[{ mainnetRulesOnRegtest: true, finalChannelPeers: [] }, false],
			[{ mainnetRulesOnRegtest: true, finalChannelPeers: [peer] }, true],
			// Without the rules nothing depends on it.
			[{}, true],
			[{ finalChannelPeers: [peer] }, true]
		] as const) {
			const node = await open({ ...options, dataDir: s.dir() } as Options);
			expect(tellsOfThem(node), JSON.stringify(options)).to.equal(tells);
		}
	});

	it('comes from the config file, and from no flag or variable, to a started daemon', async (): Promise<void> => {
		const home = s.dir();
		const was = process.env.HOME;
		fs.mkdirSync(path.join(home, '.beignet'));
		process.env.HOME = home;
		process.env.BEIGNET_FINAL_CHANNEL_PEERS = peer;
		try {
			const save = (over: object): void =>
				fs.writeFileSync(
					path.join(home, '.beignet', 'config.json'),
					JSON.stringify({
						...wallet,
						dataDir: path.join(home, 'data' + Object.keys(over).length),
						mainnetRulesOnRegtest: true,
						...over
					})
				);
			const started = async (): Promise<boolean> => {
				const daemon = await startDaemon({
					...daemonOptions(
						resolveConfig({ finalChannelPeers: [peer] } as BeignetConfig),
						0
					),
					rapidGossipSync: false,
					autoGossipSync: false
				});
				try {
					return tellsOfThem(daemon.node);
				} finally {
					await daemon.stop();
				}
			};
			save({});
			expect(await started()).to.equal(false);
			save({ finalChannelPeers: [peer] });
			expect(await started()).to.equal(true);
		} finally {
			delete process.env.BEIGNET_FINAL_CHANNEL_PEERS;
			if (was === undefined) delete process.env.HOME;
			else process.env.HOME = was;
		}
	});

	it('never keeps a wallet from starting: what is no node ID is left out with a warning, and a wallet of another kind does not read it', async (): Promise<void> => {
		const others =
			'finalChannelPeers is not used. Only a final wallet made with assetConversion reads it.';
		const noList =
			'finalChannelPeers is not used. It takes a list of node IDs.';
		const without = (entries: string): string =>
			`finalChannelPeers is read without these, which are no node IDs: ${entries}`;
		const address = `${peer}@10.0.0.1:9735`;
		const kind = (options: object): object => ({
			assetConversion: undefined,
			mainnetRulesOnRegtest: undefined,
			...options
		});
		for (const [label, over, warning, tells] of [
			['an ordinary wallet', kind({ finalTaprootWallet: undefined }), others],
			['for payments', kind({ finalCommitmentUpdates: true }), others],
			['for asset channels', kind({ assetSpliceRecovery: true }), others],
			[
				'an ordinary wallet, an empty list',
				kind({ finalTaprootWallet: undefined, finalChannelPeers: [] }),
				others
			],
			['a text', { finalChannelPeers: peer }, noList, false],
			['null', { finalChannelPeers: null }, noList, false],
			[
				'an address and a number beside an ID',
				{ finalChannelPeers: [address, peer, 2] },
				without(`${address}, 2`),
				true
			],
			[
				'a short ID',
				{ finalChannelPeers: [peer.slice(2)] },
				without(peer.slice(2)),
				false
			]
		] as Array<[string, object, string, boolean?]>) {
			const said: string[] = [];
			const node = await open({
				dataDir: s.dir(),
				mainnetRulesOnRegtest: true,
				finalChannelPeers: [peer],
				logLevel: 'warn',
				logger: {
					...noopLogger,
					warn: (text: string): void => void said.push(text)
				},
				...over
			} as unknown as Options);
			expect(
				said.filter((text): boolean => text.startsWith('finalChannelPeers')),
				label
			).to.deep.equal([warning]);
			if (tells !== undefined) expect(tellsOfThem(node), label).to.equal(tells);
		}
	});
});
