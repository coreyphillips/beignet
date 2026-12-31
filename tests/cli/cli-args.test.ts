/**
 * The options that `init` and `start` know (issue #2470). `init` refuses
 * every other word on its line and `start` warns of it, so the table has to
 * name what the code reads, what the help offers, and what any release read
 * before.
 */
import { expect } from 'chai';
import fs from 'fs';
import path from 'path';
import {
	asksForHelp,
	checkLine,
	COMMAND_OPTIONS
} from '../../src/cli/cli-args';

const SOURCE = fs.readFileSync(
	path.join(__dirname, '..', '..', 'src', 'cli', 'cli.ts'),
	'utf8'
);
const COMMANDS = ['init', 'start'] as const;
/** The functions of cli.ts that read the line of each. */
const READERS = { init: ['initializeConfig'], start: ['handleStart'] };
/** Read by the requests of every command, or before any of them. */
const EVERYWHERE = ['--api-key', '--api-token', '--pretty'];

/** What `start` of each release read, from its first to 0.47.14: none was ever taken away. */
const RELEASED = {
	values: [
		'--alias',
		'--announce-addr',
		'--api-token',
		'--backup-interval',
		'--backup-path',
		'--daily-spend-limit',
		'--extension',
		'--fee-source',
		'--guardian-token',
		'--host',
		'--log-level',
		'--network',
		'--port',
		'--recovery-guardian',
		'--recovery-mode',
		'--recovery-profile',
		'--tls-cert',
		'--tls-key',
		'--tor-proxy',
		'--watchtower'
	],
	switches: [
		'--anchors',
		'--daemon',
		'--eager-gossip-verify',
		'--guardian-serve',
		'--htlc-events',
		'--insecure',
		'--large-channels',
		'--metrics-public',
		'--no-auto-reconnect',
		'--no-forwarding',
		'--recovery-auto-apply',
		'--tor-proxy-onion-only'
	]
};

/** The options a function of cli.ts reads, by whether it reads a value. */
function readBy(name: string): { values: string[]; switches: string[] } {
	const from = SOURCE.indexOf(`function ${name}(`);
	const body = SOURCE.slice(from, SOURCE.indexOf('\n}\n', from));
	const all = (reader: string): string[] =>
		[...body.matchAll(new RegExp(`\\b${reader}\\('(--[a-z-]+)'`, 'g'))].map(
			([, option]): string => option
		);
	return {
		values: [...all('parseFlag'), ...all('parseRepeatedFlag')],
		switches: all('hasFlag')
	};
}
const sorted = (options: Iterable<string>): string[] =>
	[...new Set(options)].sort();

describe('The options of init and start', function () {
	for (const command of COMMANDS)
		it(`are those that ${command} reads, each with or without a value as it reads it`, (): void => {
			const read = READERS[command].map(readBy);
			const known = Object.entries(COMMAND_OPTIONS[command]).filter(
				([option]): boolean => !EVERYWHERE.includes(option)
			);
			const mine = (options: string[]): string[] =>
				sorted(options.filter((o): boolean => !EVERYWHERE.includes(o)));
			expect(
				sorted(known.filter(([, v]) => v !== null).map(([o]) => o))
			).to.deep.equal(mine(read.flatMap((r) => r.values)));
			expect(
				sorted(known.filter(([, v]) => v === null).map(([o]) => o))
			).to.deep.equal(mine(read.flatMap((r) => r.switches)));
		});

	it('are all that the help offers for them', (): void => {
		const help = SOURCE.slice(SOURCE.indexOf('function printHelp()'));
		const between = (from: string, to: string): string =>
			help.slice(help.indexOf(from), help.indexOf(to));
		for (const [command, text] of [
			['init', between('  init [', '  start [')],
			['start', between('Start flags:', 'Pay-retry flags:')]
		] as const) {
			const named = [...text.matchAll(/(?<![\w-])--[a-z-]+/g)].map(
				([option]): string => option
			);
			expect(named.length, command).to.be.greaterThan(5);
			for (const option of named)
				expect(COMMAND_OPTIONS[command], command).to.have.property(option);
		}
	});

	it('let every option of a released start go on, whatever is on the line beside it', (): void => {
		for (const option of RELEASED.values)
			for (const line of [
				['start', option, 'x'],
				['start', '--daemon', option, 'x', '--insecure']
			])
				expect(checkLine(line), line.join(' ')).to.deep.equal({ warnings: [] });
		for (const option of RELEASED.switches)
			expect(checkLine(['start', option]), option).to.deep.equal({
				warnings: []
			});
	});

	it('let an empty word go, which an unset variable leaves behind', (): void => {
		for (const line of [
			['start', ''],
			['start', '--alias', '', '--daemon'],
			['init', '', '--network', 'regtest']
		])
			expect(checkLine(line), line.join(' ')).to.deep.equal({ warnings: [] });
	});

	it('warn of --listen-port, with a port or without one, and are no slip for it', (): void => {
		const warnings = [
			'start does not read --listen-port. ' +
				'Set BEIGNET_LISTEN_PORT, or listenPort in config.json.'
		];
		for (const line of [
			['--listen-port'],
			['--listen-port', '9735'],
			['--listen-port=9735'],
			['--listen-port=9735', '--daemon'],
			['--guardian-serve', '--listen-port', '--daemon'],
			['--listen-port', '9735', '--port', '2113']
		])
			expect(checkLine(['start', ...line]), line.join(' ')).to.deep.equal({
				warnings
			});
	});
});

describe('A line that init or start does not understand', function () {
	it('is told what was probably meant', (): void => {
		// `start` says it as a warning too, and so goes on with its wallet.
		for (const [line, words] of [
			[
				['init', '--asset-conversoin', '--network', 'regtest'],
				'init does not know --asset-conversoin. Did you mean --asset-conversion?'
			],
			[
				['init', '--conversion'],
				'init does not know --conversion. Did you mean --asset-conversion?'
			],
			[
				['init', '--accept-device-bond'],
				'init does not know --accept-device-bond. Did you mean --accept-device-bound?'
			],
			[
				['init', 'asset-conversion'],
				'init does not know the word asset-conversion. Did you mean --asset-conversion?'
			],
			[
				['init', '--netwrok'],
				'init does not know --netwrok. Did you mean --network?'
			],
			[
				['init', '--regtest'],
				'init does not know --regtest. Did you mean --network regtest?'
			],
			[
				['init', '--network', 'regtest', '--listen-port', '9735'],
				'init does not know --listen-port.'
			],
			[
				['start', '--Port', '2113'],
				'start does not know --Port. Did you mean --port?'
			],
			[
				['start', '--port=2113'],
				'start does not know --port=. Did you mean --port with a space before its value?'
			],
			[
				['start', '--insecure=true'],
				'start does not know --insecure=. Did you mean --insecure?'
			],
			[
				['start', 'daemon'],
				'start does not know the word daemon. Did you mean --daemon?'
			],
			[
				['start', 'hlep'],
				'start does not know the word hlep. Did you mean --help?'
			],
			[
				['start', '--insecure', 'true'],
				'start takes only options, and one word on the line belongs to none. --insecure takes no value.'
			],
			[['start', '--port'], 'start needs a port after --port.'],
			[['start', '--port', '--daemon'], 'start needs a port after --port.'],
			[
				['start', '--log-level'],
				'start needs a level (debug, info, warn, error or silent) after --log-level.'
			]
		] as const)
			expect(checkLine(line), line.join(' ')).to.deep.equal({
				refusal: words,
				warnings: line[0] === 'start' ? [words] : []
			});
	});

	it('is told once for each slip that start goes on past, the first one first', (): void => {
		const none =
			'start takes only options, and one word on the line belongs to none.';
		for (const [line, warnings] of [
			[
				['--prot', '2113', '--insecure', 'true', '--daemon=true', '--daemon'],
				[
					'start does not know --prot. Did you mean --port?',
					`${none} --insecure takes no value.`,
					'start does not know --daemon=. Did you mean --daemon?'
				]
			],
			[
				['--alias', '--port', '2113', 'regtest'],
				[
					'start needs a name after --alias.',
					'start does not know the word regtest. Did you mean --network regtest?'
				]
			],
			[
				['--prot=2113', 'one', '--listen-port', '9735', 'two', 'three'],
				[
					'start does not know --prot=. Did you mean --port with a space before its value?',
					none,
					'start does not read --listen-port. Set BEIGNET_LISTEN_PORT, or listenPort in config.json.'
				]
			],
			// The word after a value that is there already belongs to nothing.
			[
				['--prot=2113', 'one'],
				[
					'start does not know --prot=. Did you mean --port with a space before its value?',
					none
				]
			],
			[['--daemon\r'], ['start does not know an option on the line.']]
		] as const)
			expect(checkLine(['start', ...line]), line.join(' ')).to.deep.equal({
				refusal: warnings[0],
				warnings
			});
		expect(checkLine(['start', '--listen-port=9735', 'one'])).to.deep.equal({
			refusal: none,
			warnings: [
				'start does not read --listen-port. Set BEIGNET_LISTEN_PORT, or listenPort in config.json.',
				none
			]
		});
	});

	it('is one line, and repeats no word that may be a secret', (): void => {
		const words =
			'legal winner thank year wave sausage worth useful legal winner thank yellow';
		const token = 'c2VjcmV0-token_that~belongs-nowhere-near-a-log';
		for (const line of [
			['init', words],
			['init', ...words.split(' ')],
			['init', '--mnemonic', words],
			['init', '--mnemonic', ...words.split(' ')],
			['init', `--mnemonic=${words}`],
			['start', token],
			['start', `-${token}`],
			['start', '--api-token', token, token],
			['start', `--api-token=${token}`],
			['start', `api-token=${token}`],
			['start', '--daemon\nlegal winner'],
			['start', 'daemon\n']
		]) {
			const { refusal = 'nothing', warnings } = checkLine(line);
			for (const said of [refusal, ...warnings]) {
				expect(said, line[1]).to.match(
					/^(init|start) (does not know|takes only options)[ -~]*[.?]$/
				);
				for (const secret of [token, 'legal', 'winner', 'yellow'])
					expect(said, line[1]).to.not.contain(secret);
				expect(said, line[1]).to.not.contain('\n');
			}
		}
	});

	it('is no other command, whose words may be free text', (): void => {
		for (const line of [
			['message', 'sign', '--netwrok'],
			['send', 'bcrt1q', '1000', 'regtest'],
			['stop', '--now'],
			['no-such-command', '--x'],
			[]
		])
			expect(checkLine(line), line.join(' ')).to.deep.equal({ warnings: [] });
	});
});

describe('Asking for the help', function () {
	it('is --help or -h anywhere, the word help first, or nothing at all', (): void => {
		for (const line of [
			[],
			['help'],
			['help', 'init'],
			['--help'],
			['-h'],
			['init', '--help'],
			['start', '--network', 'regtest', '-h'],
			['message', 'sign', '--help', 'text']
		])
			expect(asksForHelp(line), line.join(' ')).to.equal(true);
		for (const line of [
			['init'],
			['message', 'sign', 'help'],
			['message', 'sign', 'ask --help for more'],
			['address', 'label', 'bcrt1q', '-help']
		])
			expect(asksForHelp(line), line.join(' ')).to.equal(false);
	});
});
