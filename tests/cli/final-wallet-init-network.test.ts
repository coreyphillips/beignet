/**
 * Who may make a final wallet on the command line, and on which network. The
 * network has to be named, and off regtest one more word accepts that its
 * channels are lost with its folder. `init` makes files and dials nobody.
 *
 * A creation that stopped half way is finished on the network it was started
 * for. Its record names any network but regtest, whose record is as it always
 * was, and a run for another network is refused.
 */
import { expect } from 'chai';
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createHash } from 'crypto';
import { generateMnemonic, mnemonicToSeedSync } from 'bip39';
import {
	finalWalletBinding,
	provisionFinalConfig
} from '../../src/cli/final-wallet-init';
import type { BeignetConfig } from '../../src/cli/types';
import { deriveLightningKeysFromSeed } from '../../src/lightning/keys/wallet-keys';
import { SqliteStorage } from '../../src/lightning/storage/sqlite-storage';
import {
	enterNetwork,
	FIXTURE_NETWORKS,
	fixtureRecord,
	type FixtureNetworkName
} from '../lightning/helpers/final-network';
import { assertDistCliFresh, DIST_CLI } from './helpers/dist-cli';

const DIST_API = path.join(
	path.dirname(DIST_CLI),
	'..',
	'lightning',
	'channel',
	'auxiliary-api.js'
);
const NAMES = Object.keys(FIXTURE_NETWORKS) as FixtureNetworkName[];
const INVALID = 'Invalid pending final wallet initialization';
/** What is lost with the folder of such a wallet, in the words that whoever makes one has to accept. */
const DEVICE_BOUND =
	"This wallet's channels live on this disk only. " +
	'Your recovery words bring back on-chain bitcoin, never a channel or an asset. ' +
	'Two copies of this folder that run can lose what is in its channels: moved or restored, it asks for your word that no other one runs. ' +
	'If the disk is lost while channels are open, their balance is lost unless the other side closes, and even then no tool collects it yet. ' +
	'Keep it online: never off for more than a few hours, and never while a payment is open. ' +
	'Keep a confirmed coin of 25,000 sats for fees. ' +
	'Such wallets are new: one final channel holds 5,000,000 sats at most. ' +
	'An ordinary channel has no such limit and is lost with the disk too.';
const refusal = (name: string): string =>
	`The unfinished final wallet is for ${name}. Run init with --network ${name} to finish it.`;

/** Every file under `dir` with a digest of its bytes. */
function snapshot(dir: string): Record<string, string> {
	const out: Record<string, string> = {};
	for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
		const file = path.join(dir, e.name);
		if (e.isDirectory()) Object.assign(out, snapshot(file));
		else
			out[file] = createHash('sha256')
				.update(fs.readFileSync(file))
				.digest('hex');
	}
	return out;
}

describe('The network of a half-finished final wallet creation', function () {
	this.timeout(60000);
	let dir: string, dataDir: string, configFile: string, pendingFile: string;
	beforeEach((): void => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'beignet-init-network-'));
		dataDir = path.join(dir, 'wallet');
		configFile = path.join(dir, 'config.json');
		pendingFile = path.join(dir, 'final-wallet-init.pending');
	});
	afterEach((): void => fs.rmSync(dir, { recursive: true, force: true }));

	/** What every run starts from, as the config file has no wallet yet. */
	const config = (): BeignetConfig => ({ dataDir });
	const base = (): string =>
		createHash('sha256')
			.update(JSON.stringify([configFile, config()]))
			.digest('hex');

	/** Run the creation on `name`; `stop` ends it with its wallet made and its config not written. */
	function provision(name: FixtureNetworkName, stop = false): BeignetConfig {
		const undo = enterNetwork(name);
		try {
			return provisionFinalConfig(
				configFile,
				config(),
				(): string => dataDir,
				(mnemonic, at): BeignetConfig => {
					if (stop) throw new Error('stopped');
					return { mnemonic, dataDir: at, network: name };
				},
				false,
				false,
				false,
				false,
				true,
				fixtureRecord()
			);
		} finally {
			undo();
		}
	}
	const pending = (): { mnemonic: string } =>
		JSON.parse(fs.readFileSync(pendingFile, 'utf8'));

	for (const name of NAMES)
		it(`finishes a ${name} wallet with a run for ${name}`, (): void => {
			expect((): unknown => provision(name, true)).to.throw('stopped');
			const { mnemonic } = pending();
			expect(fs.readFileSync(pendingFile, 'utf8')).to.equal(
				JSON.stringify(
					{
						version: 6,
						base: base(),
						mnemonic,
						dataDir,
						...(name !== 'regtest' && { network: name })
					},
					null,
					2
				) + '\n'
			);
			expect(fs.readdirSync(dataDir)).to.include(name + '.db');

			expect(provision(name)).to.deep.equal({
				mnemonic,
				dataDir,
				network: name
			});
			expect(fs.existsSync(pendingFile)).to.equal(false);
			const undo = enterNetwork(name);
			try {
				const binding = finalWalletBinding(mnemonic, 6, fixtureRecord());
				expect(binding.network).to.equal(name);
				expect(binding.nodeId).to.equal(
					deriveLightningKeysFromSeed(
						mnemonicToSeedSync(mnemonic),
						FIXTURE_NETWORKS[name].coinType
					).nodePublicKey.toString('hex')
				);
				SqliteStorage.openFinalWallet(
					path.join(dataDir, name + '.db'),
					binding
				).close();
			} finally {
				undo();
			}
		});

	for (const name of NAMES)
		it(`refuses a run for another network than ${name}'s, and touches nothing`, (): void => {
			expect((): unknown => provision(name, true)).to.throw('stopped');
			const before = snapshot(dir);
			for (const other of NAMES)
				if (other !== name)
					expect((): unknown => provision(other)).to.throw(refusal(name));
			expect(snapshot(dir)).to.deep.equal(before);
		});

	it('does not read a record that no creation writes', (): void => {
		expect((): unknown => provision('regtest', true)).to.throw('stopped');
		const record = pending();
		for (const network of ['regtest', 'Mainnet', 'bitcoin', '', null, 1, {}]) {
			fs.writeFileSync(pendingFile, JSON.stringify({ ...record, network }), {
				mode: 0o600
			});
			expect((): unknown => provision('regtest'), String(network)).to.throw(
				INVALID
			);
		}
	});
});

describe('The network of a final wallet on the command line', function () {
	this.timeout(150000);
	let home: string, dataDir: string, config: string, pending: string;
	before(assertDistCliFresh);
	beforeEach((): void => {
		home = fs.mkdtempSync(path.join(os.tmpdir(), 'beignet-cli-network-'));
		dataDir = path.join(home, 'wallet');
		config = path.join(home, '.beignet', 'config.json');
		pending = path.join(path.dirname(config), 'final-wallet-init.pending');
		fs.mkdirSync(path.dirname(config), { mode: 0o700 });
		fs.writeFileSync(config, JSON.stringify({ dataDir }), { mode: 0o600 });
	});
	afterEach((): void => fs.rmSync(home, { recursive: true, force: true }));

	/** Run the built CLI in `home`, with none of this process's own settings. */
	function beignet(
		args: string[],
		env: Record<string, string> = {}
	): {
		signal: NodeJS.Signals | null;
		output: string;
		answer: () => {
			ok: boolean;
			result?: Record<string, string>;
			error?: { code: string; message: string };
		};
	} {
		const result = spawnSync(process.execPath, [DIST_CLI, ...args], {
			env: {
				...Object.fromEntries(
					Object.entries(process.env).filter(
						([k]): boolean => !k.startsWith('BEIGNET_')
					)
				),
				HOME: home,
				...env
			},
			encoding: 'utf8',
			timeout: 90000
		});
		if (result.error) throw result.error;
		return {
			signal: result.signal,
			output: result.stdout + result.stderr,
			answer: () => JSON.parse(result.stdout)
		};
	}

	const conversion = ['init', '--network', 'mainnet', '--asset-conversion'];
	const ACCEPT = '--accept-device-bound';
	const made = (): Record<string, string> => snapshot(home);

	it('has to be named: with none no final wallet of any kind is made', (): void => {
		const before = made();
		for (const option of [
			'--final-taproot-wallet',
			'--final-commitment-updates',
			'--dual-funded-assets',
			'--asset-splice',
			'--asset-splice-recovery',
			'--asset-conversion'
		]) {
			expect(beignet(['init', option, ACCEPT]).answer(), option).to.deep.equal({
				ok: false,
				error: {
					code: 'INVALID_PARAMS',
					message:
						'A final wallet needs its network named: add --network and its name'
				}
			});
			expect(made(), option).to.deep.equal(before);
		}
	});

	for (const [how, args, env, network] of [
		['--network', ['--network', 'regtest'], {}, undefined],
		['BEIGNET_NETWORK', [], { BEIGNET_NETWORK: 'regtest' }, undefined],
		['config.json', [], {}, 'regtest']
	] as const)
		it(`is taken from ${how}, and regtest asks for no word`, (): void => {
			if (network)
				fs.writeFileSync(config, JSON.stringify({ dataDir, network }));
			const { result } = beignet(
				['init', ...args, '--asset-conversion'],
				env
			).answer();
			expect(result).to.include({ message: 'Initialized', network: 'regtest' });
			expect(result).to.not.have.property('deviceBound');
			expect(fs.readdirSync(dataDir)).to.include('regtest.db');
		});

	it('takes the word on regtest too, where it changes nothing', (): void => {
		const { result } = beignet([
			...conversion.map((a): string => (a === 'mainnet' ? 'regtest' : a)),
			ACCEPT
		]).answer();
		expect(result).to.include({ message: 'Initialized', network: 'regtest' });
		expect(result).to.not.have.property('deviceBound');
		expect(fs.readFileSync(config, 'utf8')).to.not.match(/bound/i);
	});

	it('makes no wallet on mainnet without the word, and says what it stands for', (): void => {
		const before = made();
		const { ok, error } = beignet(conversion).answer();
		expect(ok).to.equal(false);
		expect(error).to.deep.equal({
			code: 'INVALID_PARAMS',
			message:
				'A final wallet on mainnet is made only with --accept-device-bound, which accepts this. ' +
				DEVICE_BOUND
		});
		expect(made()).to.deep.equal(before);
	});

	it('makes one on mainnet with the word, says the same again, and never asks or says it after that', (): void => {
		const { result } = beignet([...conversion, ACCEPT]).answer();
		expect(result).to.include({
			message: 'Initialized',
			network: 'mainnet',
			deviceBound: DEVICE_BOUND
		});
		expect(result!.mnemonic.split(' ')).to.have.length(12);
		expect(fs.readFileSync(config, 'utf8')).to.not.match(/bound/i);
		const files = made();
		expect(beignet(conversion).answer()).to.deep.equal({
			ok: true,
			result: { message: 'Config already exists', network: 'mainnet' }
		});
		expect(made()).to.deep.equal(files);
	});

	it('makes only a wallet for conversions on mainnet, whatever is accepted', (): void => {
		const before = made();
		for (const option of [
			'--final-taproot-wallet',
			'--final-commitment-updates',
			'--dual-funded-assets',
			'--asset-splice',
			'--asset-splice-recovery'
		])
			expect(
				beignet(['init', '--network', 'mainnet', option, ACCEPT]).answer().error
					?.message,
				option
			).to.equal(
				'Final wallet initialization requires a new mnemonic, on regtest or, with --asset-conversion, on mainnet'
			);
		expect(made()).to.deep.equal(before);
	});

	it('turns no wallet that exists into a final one, and leaves its files as they are', (): void => {
		const mnemonic = generateMnemonic();
		for (const [file, more] of [
			[{ dataDir, mnemonic, network: 'mainnet' }, {}],
			[{ dataDir, mnemonic }, {}],
			[{ dataDir }, { BEIGNET_MNEMONIC: mnemonic }]
		] as const) {
			fs.writeFileSync(config, JSON.stringify(file));
			const before = made();
			expect(
				beignet([...conversion, ACCEPT], more).answer().error?.message
			).to.equal(
				'Final wallet initialization requires a new mnemonic, on regtest or, with --asset-conversion, on mainnet'
			);
			expect(made()).to.deep.equal(before);
		}
	});

	it('is refused for testnet and signet, by init and by the repair of an asset channel', (): void => {
		const wallet = {
			dataDir,
			mnemonic: generateMnemonic(),
			finalTaprootWallet: true,
			assetConversion: true
		};
		for (const network of ['testnet', 'signet']) {
			expect(
				beignet(['init', '--network', network, '--asset-conversion']).output,
				network
			).to.contain(
				'Final wallet initialization requires a new mnemonic, on regtest or, with --asset-conversion, on mainnet'
			);
			const before = fs.readFileSync(config);
			fs.writeFileSync(config, JSON.stringify({ ...wallet, network }));
			expect(
				beignet(['restore', 'asset-channel', 'ab'.repeat(32), config]).output,
				network
			).to.contain('Asset channel repair requires the enrolled splice wallet');
			fs.writeFileSync(config, before);
			expect(fs.existsSync(pending), network).to.equal(false);
			expect(
				fs.existsSync(dataDir) ? fs.readdirSync(dataDir) : [],
				network
			).to.deep.equal([]);
		}
	});

	it('is mainnet to the end for a creation that began there', (): void => {
		// A kill once the signer is linked.
		const preload = path.join(home, 'stop.cjs');
		fs.writeFileSync(
			preload,
			`const fs = require('node:fs');
const link = fs.linkSync;
fs.linkSync = function(from, to) {
	const result = link.apply(fs, arguments);
	if (process.env.STOP && to.endsWith('.opening-signer'))
		process.kill(process.pid, 'SIGKILL');
	return result;
};
`
		);
		const env = { NODE_OPTIONS: `--require ${JSON.stringify(preload)}` };
		const init = (
			network: string,
			stop = false,
			...word: string[]
		): ReturnType<typeof beignet> =>
			beignet(['init', '--network', network, '--asset-conversion', ...word], {
				...env,
				...(stop && { STOP: '1' })
			});

		expect(init('mainnet', true, ACCEPT).signal).to.equal('SIGKILL');
		const started = fs.readFileSync(pending, 'utf8');
		expect(JSON.parse(started).network).to.equal('mainnet');
		expect(started).to.not.match(/bound/i);
		expect(init('regtest').output).to.contain(refusal('mainnet'));
		// The run that finishes it is asked too: the first may have said nothing.
		expect(init('mainnet').output).to.contain(DEVICE_BOUND);
		expect(fs.readFileSync(pending, 'utf8')).to.equal(started);

		const finished = init('mainnet', false, ACCEPT);
		expect(finished.output).to.contain(DEVICE_BOUND);
		expect(fs.existsSync(pending), finished.output).to.equal(false);
		expect(JSON.parse(fs.readFileSync(config, 'utf8'))).to.include({
			network: 'mainnet',
			finalTaprootWallet: true,
			assetConversion: true,
			dataDir
		});
		expect(
			fs.readdirSync(dataDir).filter((f): boolean => f.endsWith('.db'))
		).to.deep.equal(['mainnet.db']);
	});

	it('is no question for init alone, which makes an ordinary wallet on mainnet', (): void => {
		const { result } = beignet(['init']).answer();
		expect(result).to.include({ message: 'Initialized', network: 'mainnet' });
		expect(result).to.not.have.property('deviceBound');
		expect(
			Object.keys(JSON.parse(fs.readFileSync(config, 'utf8')))
		).to.not.include('finalTaprootWallet');
		expect(fs.existsSync(dataDir)).to.equal(false);
	});

	it('is one that a program can ask the build about, before it makes a wallet', (): void => {
		const { stdout } = spawnSync(
			process.execPath,
			[
				'-e',
				'console.log(JSON.stringify(require(process.argv[1]).AUXILIARY_CHANNELS_API.surfaces))',
				DIST_API
			],
			{ encoding: 'utf8' }
		);
		expect(JSON.parse(stdout)).to.include('mainnetFinalWallets:v1');
	});
});
