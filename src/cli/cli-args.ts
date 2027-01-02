/**
 * What the command line is asked before any command runs (issue #2470):
 * whether it wants the help, and whether `init` and `start` understand all of
 * it. Its own module because cli.ts runs main() the moment it is imported.
 */

/** Options by name, each with what its value is, or null for one that takes none. */
type Options = Readonly<Record<string, string | null>>;

const NETWORKS = ['mainnet', 'testnet', 'signet', 'regtest'];
const NETWORK = 'a network (mainnet, testnet, signet or regtest)';

/** Flags every command accepts, so they may trail its positional arguments. */
const EVERY_COMMAND: Options = {
	'--api-key': 'a key',
	'--api-token': 'a token',
	'--pretty': null
};

/** Every option that `init` and `start` read. */
export const COMMAND_OPTIONS: Readonly<Record<'init' | 'start', Options>> = {
	init: {
		...EVERY_COMMAND,
		'--network': NETWORK,
		'--alias': 'a name',
		'--final-taproot-wallet': null,
		'--final-commitment-updates': null,
		'--dual-funded-assets': null,
		'--asset-splice': null,
		'--asset-splice-recovery': null,
		'--asset-conversion': null,
		'--accept-device-bound': null
	},
	start: {
		...EVERY_COMMAND,
		'--network': NETWORK,
		'--port': 'a port',
		'--alias': 'a name',
		'--host': 'an address',
		'--anchors': null,
		'--large-channels': null,
		'--htlc-events': null,
		'--metrics-public': null,
		'--insecure': null,
		'--no-forwarding': null,
		'--eager-gossip-verify': null,
		'--no-auto-reconnect': null,
		'--backup-path': 'a path',
		'--backup-interval': 'a time in milliseconds',
		'--daily-spend-limit': 'an amount in sats',
		'--tls-cert': 'a path',
		'--tls-key': 'a path',
		'--tor-proxy': 'a host and port',
		'--tor-proxy-onion-only': null,
		'--announce-addr': 'an address',
		'--watchtower': 'an address',
		'--fee-source': 'a source (electrum, http or auto)',
		'--log-level': 'a level (debug, info, warn, error or silent)',
		'--recovery-mode': 'a mode',
		'--recovery-guardian': 'a guardian',
		'--recovery-profile': 'a profile',
		'--recovery-auto-apply': null,
		'--guardian-serve': null,
		'--guardian-token': 'a token',
		'--extension': 'the absolute path of a module',
		'--only-copy': null,
		'--accept-lost-signer': null,
		'--daemon': null
	}
};

/**
 * Options of `start` that a release read, or its help named, and that this
 * one does not read. Their warning says what to set instead, and with one of
 * them a new wallet is still made. So an option that leaves the list above
 * moves here.
 */
const FORMER_OPTIONS = new Map([
	[
		'--listen-port',
		{
			takesValue: true,
			instead: 'Set BEIGNET_LISTEN_PORT, or listenPort in config.json.'
		}
	]
]);

/** Whether the line asks for the help, wherever on it, or names no command. */
export function asksForHelp(args: readonly string[]): boolean {
	return (
		args.length === 0 ||
		args[0] === 'help' ||
		args.includes('--help') ||
		args.includes('-h')
	);
}

/** A dash of any kind: an editor or a chat makes one long dash of two hyphens. */
const DASHES = /^[-\u{2010}-\u{2015}\u{2212}]+/u;

/** The edits from one word to another, two swapped letters being one. */
function edits(a: string, b: string): number {
	const rows = [Array.from({ length: b.length + 1 }, (_, j): number => j)];
	for (let i = 1; i <= a.length; i++) {
		const row = [i];
		for (let j = 1; j <= b.length; j++) {
			row[j] = Math.min(
				rows[i - 1][j] + 1,
				row[j - 1] + 1,
				rows[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)
			);
			if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1])
				row[j] = Math.min(row[j], rows[i - 2][j - 2] + 1);
		}
		rows.push(row);
	}
	return rows[a.length][b.length];
}

/** The option that `name`, written without dashes, was probably meant to be. */
function nearest(name: string, options: Options): string | undefined {
	const [best] = [...Object.keys(options), '--help']
		.map((option): { option: string; far: number } => {
			const known = option.slice(2);
			const half =
				2 * name.length >= known.length &&
				(known.startsWith(`${name}-`) || known.endsWith(`-${name}`));
			return { option, far: half ? 1 : edits(name.toLowerCase(), known) };
		})
		.sort((a, b): number => a.far - b.far);
	return best.far <= best.option.length / 4 ? best.option : undefined;
}

export interface ILineCheck {
	/**
	 * The first thing on the line that the command does not understand, on one
	 * line. `init` is not run then, and `start` makes no wallet.
	 */
	refusal?: string;
	/** What `start` says before it goes on. */
	warnings: string[];
}

/**
 * Whether `init` and `start` understand every word of the line; other
 * commands take free text and are not asked. A line can hold a token or
 * recovery words, which belong in no log, so nothing here repeats a word
 * unless it looks like an option, is near one or names a network.
 *
 * `init` makes a wallet, so it has to understand all of it. A node that does
 * not start watches no channel, so what `start` does not understand is a
 * warning there.
 */
export function checkLine(args: readonly string[]): ILineCheck {
	const [command, ...words] = args;
	const warnings: string[] = [];
	if (command !== 'init' && command !== 'start') return { warnings };
	const options = COMMAND_OPTIONS[command];
	const isOption = (word: string | undefined): boolean =>
		word !== undefined && Object.keys(options).includes(word);
	let refusal: string | undefined;
	const warn = (text: string): void => {
		if (!warnings.includes(text)) warnings.push(text);
	};
	const refuse = (why: string, hint?: string): void => {
		const text = `${command} ${why}.${hint ? ` ${hint}` : ''}`;
		refusal ??= text;
		if (command === 'start') warn(text);
	};

	for (let i = 0; i < words.length; i++) {
		const word = words[i];
		const next = words[i + 1];
		// What an unset variable leaves on the line of a service.
		if (word === '') continue;
		if (isOption(word)) {
			const value = options[word];
			if (value === null) continue;
			// Without a path, --extension is refused where it is read.
			if (word !== '--extension' && (next === undefined || isOption(next)))
				refuse(`needs ${value} after ${word}`);
			else i++;
			continue;
		}
		const [name, ...rest] = word.split('=');
		const former = command === 'start' ? FORMER_OPTIONS.get(name) : undefined;
		if (former) {
			warn(`start does not read ${name}. ${former.instead}`);
			if (former.takesValue && !rest.length && !isOption(next)) i++;
			continue;
		}

		const bare = name.replace(DASHES, '');
		const shown = name + (rest.length ? '=' : '');
		const plain = /^[a-z][a-z0-9-]{0,39}$/i.test(bare);
		const meant = NETWORKS.includes(bare)
			? '--network'
			: plain
			? nearest(bare, options)
			: undefined;
		const network = [bare, ...rest, next].find(
			(w): boolean => w !== undefined && NETWORKS.includes(w)
		);
		const hint =
			meant === '--network' && network
				? `Did you mean --network ${network}?`
				: meant && rest.length && options[meant]
				? `Did you mean ${meant} with a space before its value?`
				: meant && `Did you mean ${meant}?`;
		const before = words[i - 1];
		if (DASHES.test(word)) {
			refuse(`does not know ${plain ? shown : 'an option on the line'}`, hint);
			// A word after it is its value, and no slip of its own.
			if (!rest.length && next !== undefined && !DASHES.test(next)) i++;
		} else if (meant) refuse(`does not know the word ${shown}`, hint);
		else
			refuse(
				'takes only options, and one word on the line belongs to none',
				isOption(before) ? `${before} takes no value.` : undefined
			);
	}
	return { ...(refusal !== undefined && { refusal }), warnings };
}
