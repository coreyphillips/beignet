/**
 * What the command line does before any command runs (issue #2470). `--help`
 * or `-h` anywhere on it prints the help and does nothing else. `init` refuses
 * a line it does not understand whole, before it writes anything: `init
 * --netwrok regtest` made a wallet on mainnet. `start` warns of the same and
 * starts, since a node that is off watches no channel. Where it would have to
 * make a new wallet it refuses too.
 *
 * Every case runs the built CLI in a home of its own, behind a guard that
 * ends the process at the first write, connection or child process. So no case
 * makes a wallet or starts a node, also on a build without the refusals.
 */
import { expect } from 'chai';
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { assertDistCliFresh, DIST_CLI } from './helpers/dist-cli';

/** The exit code of a run that the guard ended. */
const GUARDED = 97;
const HELP = 'beignet - AI-friendly Bitcoin + Lightning CLI';
const WORDS = `${'abandon '.repeat(11)}about`;

const GUARD = `
const fs = require('node:fs');
const net = require('node:net');
const childProcess = require('node:child_process');
const Module = require('node:module');
const end = (what) => {
	fs.writeSync(2, 'GUARD: ' + what + '\\n');
	process.exit(${GUARDED});
};
const writes = ['writeFile', 'appendFile', 'mkdir', 'mkdtemp', 'rename',
	'unlink', 'rm', 'rmdir', 'chmod', 'link', 'symlink', 'copyFile', 'cp',
	'truncate', 'utimes', 'createWriteStream'];
for (const [module, suffix] of [[fs, 'Sync'], [fs, ''], [fs.promises, '']])
	for (const name of writes)
		if (module[name + suffix])
			module[name + suffix] = (at) => end(name + ' ' + at);
for (const [module, name] of [[fs, 'openSync'], [fs, 'open'], [fs.promises, 'open']]) {
	const open = module[name];
	module[name] = function (at, flags, ...rest) {
		if (typeof flags === 'string' && flags !== 'r') end('open ' + at);
		return open.call(this, at, flags, ...rest);
	};
}
net.Socket.prototype.connect = () => end('connect');
net.Server.prototype.listen = () => end('listen');
for (const name of ['spawn', 'spawnSync', 'fork', 'exec', 'execFile', 'execSync', 'execFileSync'])
	childProcess[name] = () => end(name);
const load = Module._load;
Module._load = function (request) {
	const loaded = load.apply(this, arguments);
	return request === 'better-sqlite3'
		? new Proxy(loaded, { construct: () => end('sqlite') })
		: loaded;
};
`;

/** Runs the lines of LINES one after the other in one process, up to their first wait. */
const LOOP = `
const cli = process.env.CLI;
for (const line of JSON.parse(process.env.LINES)) {
	process.argv = [process.execPath, cli, ...line];
	delete require.cache[cli];
	process.stdout.write('\\n== ' + line.join(' ') + '\\n');
	require(cli);
}
`;

interface IRun {
	code: number | null;
	stdout: string;
	stderr: string;
}

describe('The command line, before any command runs', function () {
	this.timeout(150_000);
	let home: string;
	before(assertDistCliFresh);
	beforeEach((): void => {
		home = fs.mkdtempSync(path.join(os.tmpdir(), 'beignet-cli-line-'));
		fs.writeFileSync(path.join(home, 'guard.cjs'), GUARD);
		fs.writeFileSync(path.join(home, 'loop.cjs'), LOOP);
	});
	afterEach((): void => fs.rmSync(home, { recursive: true, force: true }));

	function run(file: string, args: string[], env: object = {}): IRun {
		const done = spawnSync(
			process.execPath,
			['--require', path.join(home, 'guard.cjs'), file, ...args],
			{
				env: {
					...Object.fromEntries(
						Object.entries(process.env).filter(
							([k]): boolean => !k.startsWith('BEIGNET_')
						)
					),
					HOME: home,
					USERPROFILE: home,
					...env
				},
				encoding: 'utf8',
				maxBuffer: 2 ** 24,
				timeout: 90_000
			}
		);
		if (done.error) throw done.error;
		return { code: done.status, stdout: done.stdout, stderr: done.stderr };
	}
	const beignet = (...args: string[]): IRun => run(DIST_CLI, args);

	/** Every line prints the help once, and nothing is written, dialled or started. */
	function onlyHelps(lines: string[][]): void {
		const before = fs.readdirSync(home);
		const { code, stdout, stderr } = run(path.join(home, 'loop.cjs'), [], {
			CLI: DIST_CLI,
			LINES: JSON.stringify(lines)
		});
		const [first, ...answers] = stdout.split('\n== ');
		expect(first).to.equal('');
		for (const [i, answer] of answers.entries()) {
			const [line, ...printed] = answer.split('\n');
			expect(line).to.equal(lines[i].join(' '));
			expect(printed[0], line).to.equal(HELP);
			expect(answer.split(HELP).length, line).to.equal(2);
		}
		expect(answers.length, stderr).to.equal(lines.length);
		expect([code, stderr]).to.deep.equal([0, '']);
		expect(fs.readdirSync(home)).to.deep.equal(before);
	}

	/** The commands main() knows, read from its source. */
	const commands = (): string[] => {
		const source = fs.readFileSync(
			path.join(__dirname, '..', '..', 'src', 'cli', 'cli.ts'),
			'utf8'
		);
		const main = source.slice(source.indexOf('async function main()'));
		return [
			...main.slice(0, main.indexOf('\n}\n')).matchAll(/^\t\tcase '([^']+)':/gm)
		].map(([, name]): string => name);
	};
	const asking = (command: string): string[][] => [
		[command, '--help'],
		[command, '-h'],
		[command, 'one', '--two', '--help', 'three']
	];

	it('prints the help and does nothing else for --help and -h, for every command but init and start', (): void => {
		const others = commands().filter((c): boolean => !/^(init|start)$/.test(c));
		expect(others.length).to.be.greaterThan(50);
		onlyHelps(others.flatMap(asking));
	});

	it('prints the help and does nothing else for init and start', (): void => {
		onlyHelps([
			...['init', 'start'].flatMap(asking),
			['init', '--network', 'regtest', '--help'],
			['init', '--asset-conversion', '-h'],
			['start', '--network', '--help']
		]);
	});

	it('prints the help for no command at all, for help and for help before a command', (): void => {
		onlyHelps([[], ['help'], ['help', 'init'], ['--help'], ['-h', 'start']]);
	});

	/**
	 * A config with the words of a wallet, and what its folder holds: the files
	 * `held`, or no folder at all. The guard ends each start at that folder.
	 */
	const configured = (...held: string[]): void => {
		for (const file of held) {
			fs.mkdirSync(path.join(home, 'data'), { recursive: true });
			fs.writeFileSync(path.join(home, 'data', file), '');
		}
		fs.mkdirSync(path.join(home, '.beignet'), { mode: 0o700 });
		fs.writeFileSync(
			path.join(home, '.beignet', 'config.json'),
			JSON.stringify({
				mnemonic: WORDS,
				network: 'regtest',
				dataDir: path.join(home, 'data'),
				electrumHost: '127.0.0.1',
				electrumPort: 65529,
				electrumTls: false
			}),
			{ mode: 0o600 }
		);
	};
	const DASHES = [0x2010, 0x2013, 0x2014, 0x2212].map((c): string =>
		String.fromCodePoint(c)
	);

	const slips: Array<[args: string[], words: string]> = [
		[
			['--netwrok', 'regtest'],
			'does not know --netwrok. Did you mean --network regtest?'
		],
		[
			['--network=regtest'],
			'does not know --network=. Did you mean --network regtest?'
		],
		[
			['-network', 'regtest'],
			'does not know -network. Did you mean --network regtest?'
		],
		...DASHES.map((dash): [string[], string] => [
			[`${dash}network`, 'regtest'],
			`does not know ${dash}network. Did you mean --network regtest?`
		]),
		[
			['regtest'],
			'does not know the word regtest. Did you mean --network regtest?'
		],
		[
			['--alias', 'bob', 'mainnet'],
			'does not know the word mainnet. Did you mean --network mainnet?'
		],
		[
			['--network'],
			'needs a network (mainnet, testnet, signet or regtest) after --network.'
		],
		[['--frobnicate'], 'does not know --frobnicate.']
	];
	const expectRefusal = (said: IRun, message: string, before = ''): void => {
		expect([said.code, said.stderr]).to.deep.equal([
			1,
			`${before}beignet: ${message}\n`
		]);
		expect(JSON.parse(said.stdout)).to.deep.equal({
			ok: false,
			error: { code: 'INVALID_PARAMS', message }
		});
	};
	const NO_WALLET = 'No wallet here fits this line, and it makes no new one.';

	for (const [args, words] of slips) {
		const line = args.join(' ');
		it(`refuses init ${line} and touches nothing`, (): void => {
			expectRefusal(beignet('init', ...args), `init ${words}`);
		});

		it(`warns of start ${line} and goes on with its wallet, or makes none`, (): void => {
			configured('regtest.db');
			const { code, stderr } = beignet('start', ...args);
			const warning = `beignet: warning: start ${words}\n`;
			// It asks the wallet that is there of which kind it is.
			expect([code, stderr]).to.deep.equal([
				GUARDED,
				`${warning}GUARD: sqlite\n`
			]);
			for (const other of [['mainnet.db'], []]) {
				for (const folder of ['data', '.beignet'])
					fs.rmSync(path.join(home, folder), { recursive: true });
				configured(...other);
				fs.mkdirSync(path.join(home, 'data'), { recursive: true });
				expectRefusal(
					beignet('start', ...args),
					`start ${words} ${NO_WALLET}`,
					warning
				);
			}
		});
	}

	it('goes on with a wallet whose database a restore had moved aside', (): void => {
		configured('regtest.capsule-restore.json');
		expect(beignet('start', '--frobnicate').code).to.equal(GUARDED);
	});

	it('looks for the wallet where a start would make it, with the words alone too', (): void => {
		const start = (...args: string[]): IRun =>
			run(DIST_CLI, ['start', ...args], {
				BEIGNET_MNEMONIC: WORDS,
				BEIGNET_NETWORK: 'regtest'
			});
		// Private already, or the guard ends the start where it makes it so.
		fs.mkdirSync(path.join(home, '.beignet'), { mode: 0o700 });
		expect(start('--frobnicate').code).to.equal(1);
		const { stderr } = start();
		const [, folder] = /^GUARD: mkdir (.+)\n$/.exec(stderr)!;
		fs.mkdirSync(folder, { recursive: true });
		fs.writeFileSync(path.join(folder, 'regtest.db'), '');
		// As far as the start without the slip.
		const { code, stderr: said } = start('--frobnicate');
		expect([code, said]).to.deep.equal([
			GUARDED,
			`beignet: warning: start does not know --frobnicate.\n${start().stderr}`
		]);
	});

	it('goes on with every line it understands, up to the first write', (): void => {
		// The guard ends each at the folder that init, or the start, makes first.
		for (const args of [
			['init'],
			['init', '--network', 'regtest', '--alias', '--odd-alias'],
			['init', '--pretty', '--network', 'signet', '--api-key', '-key']
		]) {
			const { code, stderr } = beignet(...args);
			expect([code, stderr], args.join(' ')).to.deep.equal([
				GUARDED,
				`GUARD: mkdir ${path.join(home, '.beignet')}\n`
			]);
		}
		configured();
		for (const args of [
			['start'],
			['start', '--network', 'regtest', '--alias', '--odd-alias', '--anchors'],
			['start', '--watchtower', 'a', '--watchtower', 'b', '--api-token', '--x']
		]) {
			const { code, stderr } = beignet(...args);
			expect([code, stderr], args.join(' ')).to.deep.equal([
				GUARDED,
				`GUARD: mkdir ${path.join(home, 'data')}\n`
			]);
		}
	});

	it('starts with a warning on --listen-port, which the help of every release named and none read, with a new wallet too', (): void => {
		configured();
		for (const args of [['--listen-port', '9735'], ['--listen-port=9735']]) {
			const { code, stderr } = beignet('start', ...args);
			expect([code, stderr], args.join(' ')).to.deep.equal([
				GUARDED,
				'beignet: warning: start does not read --listen-port. ' +
					'Set BEIGNET_LISTEN_PORT, or listenPort in config.json.\n' +
					`GUARD: mkdir ${path.join(home, 'data')}\n`
			]);
		}
		expect(beignet('init', '--listen-port', '9735').code).to.equal(1);
	});

	it('leaves the free text of the other commands alone', (): void => {
		// Each gets as far as its request to the daemon.
		for (const args of [
			['message', 'sign', '--netwrok regtest'],
			['address', 'label', 'bcrt1q', '--my', '-label'],
			['invoice', 'create', '1000', '-coffee']
		]) {
			const { code, stderr } = beignet(...args);
			expect([code, stderr], args.join(' ')).to.deep.equal([
				GUARDED,
				'GUARD: connect\n'
			]);
		}
	});
});
