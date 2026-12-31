/**
 * A node that has a wallet starts, whatever a person got wrong on its line or
 * in its list of peers (issue #2470): a node that is off watches no channel.
 * It says each slip on stderr, at the default log level too, where the daemon
 * itself is silent. Runs the built CLI offline, on regtest, in a home of its
 * own.
 */
import { expect } from 'chai';
import { spawn } from 'child_process';
import { once } from 'events';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';
import { assertDistCliFresh, DIST_CLI } from './helpers/dist-cli';

describe('beignet start with slips, where a wallet is', function () {
	this.timeout(150_000);
	let home: string;
	before(assertDistCliFresh);
	beforeEach((): void => {
		home = fs.mkdtempSync(path.join(os.tmpdir(), 'beignet-start-slips-'));
		fs.mkdirSync(path.join(home, '.beignet'), { mode: 0o700 });
	});
	afterEach((): void => fs.rmSync(home, { recursive: true, force: true }));

	async function freePort(): Promise<number> {
		const probe = net.createServer().listen(0, '127.0.0.1');
		await once(probe, 'listening');
		const { port } = probe.address() as net.AddressInfo;
		probe.close();
		await once(probe, 'close');
		return port;
	}

	/** Start the node of `config`, stop it once it runs, and return its warnings. */
	async function started(config: object, ...args: string[]): Promise<string[]> {
		fs.writeFileSync(
			path.join(home, '.beignet', 'config.json'),
			JSON.stringify({
				mnemonic: `${'abandon '.repeat(11)}about`,
				network: 'regtest',
				dataDir: path.join(home, 'data'),
				electrumHost: '127.0.0.1',
				electrumPort: 65529,
				electrumTls: false,
				daemonPort: await freePort(),
				...config
			}),
			{ mode: 0o600 }
		);
		const child = spawn(process.execPath, [DIST_CLI, 'start', ...args], {
			env: {
				...Object.fromEntries(
					Object.entries(process.env).filter(
						([k]): boolean => !k.startsWith('BEIGNET_')
					)
				),
				HOME: home,
				USERPROFILE: home
			}
		});
		let stdout = '';
		let stderr = '';
		child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
		child.stdout.on('data', (chunk: Buffer): void => {
			const ran = stdout.includes('Node started');
			stdout += chunk.toString();
			// Once: a second signal would end it without its shutdown.
			if (!ran && stdout.includes('Node started')) child.kill('SIGINT');
		});
		const killer = setTimeout(() => child.kill('SIGKILL'), 60_000);
		const [code] = await once(child, 'close');
		clearTimeout(killer);
		expect(stdout, stderr).to.contain('Node started');
		expect(code, stderr).to.equal(0);
		return [...stderr.matchAll(/^beignet: warning: (.+)$/gm)].map(
			([, warning]): string => warning
		);
	}

	it('says each of them and runs', async (): Promise<void> => {
		// The first start makes the wallet, from a line with nothing wrong.
		const usual = await started({});
		const slips = [
			'start does not know the word regtest. Did you mean --network regtest?',
			'start does not know --prot. Did you mean --port?',
			'start does not know --daemon=. Did you mean --daemon?',
			'start does not read --listen-port. Set BEIGNET_LISTEN_PORT, or listenPort in config.json.',
			'start needs a name after --alias.'
		];
		const said = await started(
			{ finalChannelPeers: ['nobody'] },
			...['regtest', '--prot', '2113', '--daemon=true'],
			...['--listen-port=9735', '--alias']
		);
		expect(said).to.deep.equal([
			...slips,
			...usual,
			'finalChannelPeers is not used. Only a final wallet made with assetConversion reads it.'
		]);
	});
});
