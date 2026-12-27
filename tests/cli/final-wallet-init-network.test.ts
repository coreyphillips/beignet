/**
 * A final wallet creation that stopped half way is finished on the network it
 * was started for. Its record names any network but regtest, whose record is
 * as it always was, and a run for another network is refused. The command
 * line itself takes no network but regtest.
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

const DIST_RECORDS = path.join(
	path.dirname(DIST_CLI),
	'..',
	'lightning',
	'storage',
	'final-wallet-network.js'
);
const NAMES = Object.keys(FIXTURE_NETWORKS) as FixtureNetworkName[];
const INVALID = 'Invalid pending final wallet initialization';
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
	): { signal: NodeJS.Signals | null; output: string } {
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
		return { signal: result.signal, output: result.stdout + result.stderr };
	}

	it('is refused for every network but regtest, by init and by the repair of an asset channel', (): void => {
		const wallet = {
			dataDir,
			mnemonic: generateMnemonic(),
			finalTaprootWallet: true,
			assetConversion: true
		};
		for (const network of ['mainnet', 'testnet', 'signet']) {
			expect(
				beignet(['init', '--network', network, '--asset-conversion']).output,
				network
			).to.contain(
				'Final wallet initialization requires a new regtest mnemonic'
			);
			const before = fs.readFileSync(config);
			fs.writeFileSync(config, JSON.stringify({ ...wallet, network }));
			expect(
				beignet(['restore', 'asset-channel', 'ab'.repeat(32), config]).output,
				network
			).to.contain(
				'Asset channel repair requires the enrolled regtest splice wallet'
			);
			fs.writeFileSync(config, before);
			expect(fs.existsSync(pending), network).to.equal(false);
			expect(
				fs.existsSync(dataDir) ? fs.readdirSync(dataDir) : [],
				network
			).to.deep.equal([]);
		}
	});

	it('is mainnet to the end for a creation that began there, once mainnet is open', (): void => {
		// The constant that only tests flip, and a kill once the signer is linked.
		const preload = path.join(home, 'open.cjs');
		fs.writeFileSync(
			preload,
			`
const fs = require('node:fs');
const link = fs.linkSync;
require(${JSON.stringify(DIST_RECORDS)}).mainnetFinalWallets.enabled = true;
fs.linkSync = function(from, to) {
	const result = link.apply(fs, arguments);
	if (process.env.STOP && to.endsWith('.opening-signer'))
		process.kill(process.pid, 'SIGKILL');
	return result;
};
`
		);
		const init = (network: string, stop = false): ReturnType<typeof beignet> =>
			beignet(['init', '--network', network, '--asset-conversion'], {
				NODE_OPTIONS: `--require ${JSON.stringify(preload)}`,
				...(stop && { STOP: '1' })
			});

		expect(init('mainnet', true).signal).to.equal('SIGKILL');
		const started = fs.readFileSync(pending, 'utf8');
		expect(JSON.parse(started).network).to.equal('mainnet');
		expect(init('regtest').output).to.contain(refusal('mainnet'));
		expect(fs.readFileSync(pending, 'utf8')).to.equal(started);

		const finished = init('mainnet');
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
});
