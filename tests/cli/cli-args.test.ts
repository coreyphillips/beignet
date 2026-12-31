/**
 * The options that `init` and `start` know (issue #2470). The table refuses
 * every other word on their line, so it has to name what the code reads, what
 * the help offers, and what any release read before: a node that no longer
 * starts after an update watches no channel.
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

	it('warn of --listen-port, with a port or without one, and go on', (): void => {
		const warnings = [
			'start does not read --listen-port. ' +
				'Set BEIGNET_LISTEN_PORT, or listenPort in config.json.'
		];
		for (const line of [
			['--listen-port'],
			['--listen-port', '9735'],
			['--guardian-serve', '--listen-port', '--daemon'],
			['--listen-port', '9735', '--port', '2113']
		])
			expect(checkLine(['start', ...line]), line.join(' ')).to.deep.equal({
				warnings
			});
	});
});

describe('A line that init or start does not understand', function () {
	const refusal = (...line: string[]): string | undefined =>
		checkLine(line).refusal;

	it('is told what was probably meant', (): void => {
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
			expect(refusal(...line), line.join(' ')).to.equal(words);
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
			const said = refusal(...line) ?? 'nothing';
			expect(said, line[1]).to.match(
				/^(init|start) (does not know|takes only options)[ -~]*[.?]$/
			);
			for (const secret of [token, 'legal', 'winner', 'yellow'])
				expect(said, line[1]).to.not.contain(secret);
			expect(said, line[1]).to.not.contain('\n');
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
