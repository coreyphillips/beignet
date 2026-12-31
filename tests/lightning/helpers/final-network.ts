/**
 * The network the final wallet fixtures enroll on, and a watch over a
 * wallet's life that catches a site which takes another network's.
 *
 * Every fixture makes regtest wallets unless a test enters mainnet here. The
 * facts are written out rather than read from the engine's records
 * (src/lightning/storage/final-wallet-network.ts), so a wrong record fails.
 */
import fs from 'fs';
import path from 'path';
import ts from 'typescript';
import type { BIP32Interface } from 'bip32';
import { setCryptoProvider } from '../../../src/lightning/crypto/provider';
import { Network } from '../../../src/lightning/invoice/types';
import type { IFinalWalletNetwork } from '../../../src/lightning/storage/final-wallet-network';
import { bip32 } from '../../../src/utils/ecc-apis';
import { createCountingCryptoProvider } from './counting-crypto-provider';

type Records =
	typeof import('../../../src/lightning/storage/final-wallet-network');

const SRC = path.join(__dirname, '..', '..', '..', 'src');
const RECORDS = 'lightning/storage/final-wallet-network';

/** The engine's network records, or "not implemented" on a tree without them. */
export function records(): Records {
	const file = path.join(SRC, RECORDS);
	try {
		return require(file) as Records;
	} catch (error) {
		const e = error as NodeJS.ErrnoException;
		if (e?.code === 'MODULE_NOT_FOUND' && String(e.message).includes(file))
			throw new Error('not implemented: src/' + RECORDS);
		throw error;
	}
}

// ---------------------------------------------------------------------------
// The network of the fixtures
// ---------------------------------------------------------------------------

export type FixtureNetworkName = 'regtest' | 'mainnet';
export interface IFixtureNetwork {
	name: FixtureNetworkName;
	network: Network;
	coinType: number;
	/** In the byte order of the BOLT messages. */
	chainHash: Buffer;
}
export const FIXTURE_NETWORKS: Record<FixtureNetworkName, IFixtureNetwork> = {
	regtest: {
		name: 'regtest',
		network: Network.REGTEST,
		coinType: 1,
		chainHash: Buffer.from(
			'06226e46111a0b59caaf126043eb5bbf28c34f3a5e332a1fc7b2b73cf188910f',
			'hex'
		)
	},
	mainnet: {
		name: 'mainnet',
		network: Network.MAINNET,
		coinType: 0,
		chainHash: Buffer.from(
			'6fe28c0ab6f1b372c1a6a246ae63f74f931e8365e15a089c68d6190000000000',
			'hex'
		)
	}
};

let current = FIXTURE_NETWORKS.regtest;
export const fixtureNetwork = (): IFixtureNetwork => current;

/** The engine's record to enroll a fixture wallet with, named also where it is the only one admitted. */
export const fixtureRecord = (): IFinalWalletNetwork =>
	records().finalNetworkNamed(current.name)!;

/** A final wallet's store or chain backend that a test made itself names the fixtures' network here. */
export function named<T extends object>(store: T): T {
	records().bindFinalNetwork(store, JSON.stringify([6, 'node', current.name]));
	return store;
}

/**
 * Enroll the fixtures' wallets on `name` from now on, with the engine's gate
 * open for mainnet. Returns the undo.
 */
export function enterNetwork(name: FixtureNetworkName): () => void {
	const before = current;
	const gate = name === 'mainnet' ? records().mainnetFinalWallets : undefined;
	const was = gate?.enabled;
	if (gate) gate.enabled = true;
	current = FIXTURE_NETWORKS[name];
	return (): void => {
		current = before;
		if (gate) gate.enabled = was!;
	};
}

// ---------------------------------------------------------------------------
// The call sites of the key helpers
// ---------------------------------------------------------------------------

/** The helpers of the records module, which are the only way to a final wallet's keys. */
const KEY_HELPERS = [
	'finalNodeKeys',
	'finalNodeKeysFromSeed',
	'finalChannelKeys'
];

export interface IKeySite {
	/** Under src/. */
	file: string;
	/** The function it is in and its place there, from 1. */
	label: string;
	from: number;
	to: number;
}

function functionOf(node: ts.Node): string {
	const names: string[] = [];
	for (let n: ts.Node | undefined = node; n; n = n.parent) {
		if (ts.isConstructorDeclaration(n)) names.unshift('constructor');
		else if (
			(ts.isFunctionDeclaration(n) ||
				ts.isMethodDeclaration(n) ||
				ts.isAccessor(n) ||
				ts.isClassDeclaration(n)) &&
			n.name
		)
			names.unshift(n.name.getText());
	}
	return names.join('.');
}

/** Every call of a key helper under src/, read from the sources. */
export function keySites(): IKeySite[] {
	const out: IKeySite[] = [];
	const read = (dir: string): void => {
		for (const e of fs.readdirSync(path.join(SRC, dir), {
			withFileTypes: true
		})) {
			const file = path.posix.join(dir, e.name);
			if (e.isDirectory()) read(file);
			if (!file.endsWith('.ts') || file === RECORDS + '.ts') continue;
			const text = fs.readFileSync(path.join(SRC, file), 'utf8');
			if (!KEY_HELPERS.some((name): boolean => text.includes(name))) continue;
			const source = ts.createSourceFile(
				file,
				text,
				ts.ScriptTarget.Latest,
				true
			);
			const counts = new Map<string, number>();
			const visit = (node: ts.Node): void => {
				if (
					ts.isCallExpression(node) &&
					ts.isIdentifier(node.expression) &&
					KEY_HELPERS.includes(node.expression.text)
				) {
					const owner = functionOf(node);
					const n = (counts.get(owner) ?? 0) + 1;
					counts.set(owner, n);
					const line = (at: number): number =>
						source.getLineAndCharacterOfPosition(at).line + 1;
					out.push({
						file,
						label: `${owner} ${n}`,
						from: line(node.getStart()),
						to: line(node.getEnd())
					});
				}
				ts.forEachChild(node, visit);
			};
			visit(source);
		}
	};
	read('');
	return out;
}

// ---------------------------------------------------------------------------
// The watch
// ---------------------------------------------------------------------------

/** What a wallet did with its network while it was watched. */
export interface INetworkWatch {
	/** Keys asked for under another coin type, and who asked. */
	wrongKeys: string[];
	/** Another network's chain hash in what was hashed or sent. */
	wrongHashes: string[];
	/** The callers under src/ that got keys, as `file:line`. */
	callers: Set<string>;
	/** The digests that covered the wallet's own chain hash, by their tag. */
	digests: Set<string>;
	/** Check messages a side sent; each must be free of the other chain hash. */
	sent(messages: readonly { type: number; payload: Buffer }[]): void;
	stop(): void;
}

const HARDENED = 0x80000000;
const LN_PURPOSE = HARDENED + 1017;

/** The first frame under src/ that is neither the derivation nor its helper. */
function callerOf(stack: string): string {
	for (const line of stack.split('\n')) {
		const at = /[\\/]src[\\/](.+\.ts):(\d+):\d+/.exec(line);
		if (!at) continue;
		const file = at[1].split(path.sep).join('/');
		if (file === RECORDS + '.ts' || file.startsWith('lightning/keys/'))
			continue;
		return `${file}:${at[2]}`;
	}
	return 'a test';
}

/**
 * Watch every key derived and every digest made in this process while a
 * wallet of the fixtures' network lives. A key under m/1017' of any other
 * coin type throws, as a root that cannot derive it would, and is kept in
 * `wrongKeys` in case the engine contains the error.
 */
export function watchNetwork(): INetworkWatch {
	const own = current;
	const others = Object.values(FIXTURE_NETWORKS).filter(
		(n): boolean => n !== own
	);
	const watch: INetworkWatch = {
		wrongKeys: [],
		wrongHashes: [],
		callers: new Set(),
		digests: new Set(),
		sent(messages): void {
			for (const { type, payload } of messages)
				for (const other of others)
					if (forms(other.chainHash).some((f): boolean => payload.includes(f)))
						watch.wrongHashes.push(`message ${type}: ${other.name}`);
		},
		stop(): void {
			node.derive = derive;
			setCryptoProvider(null);
		}
	};

	// derivePath and deriveHardened take each step through this method too.
	const node = Object.getPrototypeOf(
		bip32.fromSeed(Buffer.alloc(32, 1))
	) as BIP32Interface;
	const { derive } = node;
	const lines = new Map<string, string>();
	node.derive = function (this: BIP32Interface, index: number): BIP32Interface {
		if (this.depth !== 1 || this.index !== LN_PURPOSE)
			return derive.call(this, index);
		const caller = callerAt(lines);
		if (index !== HARDENED + own.coinType) {
			watch.wrongKeys.push(`${caller} asked for coin type ${index - HARDENED}`);
			throw new Error(
				`A ${own.name} wallet asked for a key of coin type ${index - HARDENED}`
			);
		}
		watch.callers.add(caller);
		return derive.call(this, index);
	};

	const inner = createCountingCryptoProvider().provider;
	setCryptoProvider({
		...inner,
		sha256(data: Uint8Array): Uint8Array {
			const bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
			for (const other of others)
				if (forms(other.chainHash).some((f): boolean => bytes.includes(f)))
					watch.wrongHashes.push(`${tagOf(bytes)}: ${other.name}`);
			if (forms(own.chainHash).some((f): boolean => bytes.includes(f)))
				watch.digests.add(tagOf(bytes));
			return inner.sha256(data);
		}
	});
	return watch;
}

/** A chain hash as messages, digests and JSON carry it, in either byte order. */
const forms = (hash: Buffer): Buffer[] => {
	const display = Buffer.from(hash).reverse();
	return [
		hash,
		display,
		Buffer.from(hash.toString('hex')),
		Buffer.from(display.toString('hex'))
	];
};

/** The domain a digest's preimage starts with, or its first bytes. */
function tagOf(preimage: Buffer): string {
	const head = preimage.subarray(0, 64).toString('latin1');
	return (
		/[a-z-]+(?:\/[a-z0-9-]+)+/.exec(head)?.[0] ??
		preimage.subarray(0, 8).toString('hex')
	);
}

/** `callerOf` the running derivation, mapped to a source line once per place. */
function callerAt(lines: Map<string, string>): string {
	const limit = Error.stackTraceLimit;
	const prepare = Error.prepareStackTrace;
	Error.stackTraceLimit = 14;
	try {
		// The key is the unmapped stack: mapping each one to TypeScript is slow.
		Error.prepareStackTrace = (_error, sites): string =>
			sites
				.map((s): string => `${s.getFileName()}:${s.getLineNumber()}`)
				.join('|');
		const raw = new Error().stack as unknown as string;
		Error.prepareStackTrace = prepare;
		const known = lines.get(raw);
		if (known) return known;
		const caller = callerOf(String(new Error().stack));
		lines.set(raw, caller);
		return caller;
	} finally {
		Error.stackTraceLimit = limit;
		Error.prepareStackTrace = prepare;
	}
}
