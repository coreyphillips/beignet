/**
 * No final or asset code spells a network. A final wallet's coin type, chain
 * hash and names come from the record its sealed identity picks
 * (storage/final-wallet-network.ts). A site that spells them itself works on
 * regtest and derives a mainnet wallet's keys from the wrong path, which is
 * a channel nobody can sign for, so this reads the sources and refuses one.
 */
import { expect } from 'chai';
import * as fs from 'fs';
import * as path from 'path';
import * as ts from 'typescript';

const SRC = path.join(__dirname, '..', '..', 'src');
const RECORDS = 'lightning/storage/final-wallet-network.ts';
const SCOPE = [
	'lightning/storage',
	'lightning/channel',
	'lightning/chain',
	'lightning/features',
	'lightning/message/asset-open.ts',
	'cli/asset-channel-frame.ts',
	'cli/cli.ts',
	'cli/final-wallet-init.ts',
	'cli/restore.ts'
];
/** Final and asset files that live among the node's own. */
const NODE_FILES = /^lightning\/node\/(asset|final)-/;

const NODE_KEYS =
	'finalNodeKeys(finalNetworkOf(storage), root), or finalNodeKeysFromSeed(network, seed)';
const CHANNEL_KEYS = 'finalChannelKeys(finalNetworkOf(storage), root, index)';
const EITHER_KEYS = 'finalNodeKeys or finalChannelKeys, which take the record';
const GATE = 'admitsFinalNetwork(generation, name)';

/** A name these files may not use, and what to call instead. */
const INSTEAD: Record<string, string> = {
	deriveLightningKeys: NODE_KEYS,
	deriveLightningKeysFromSeed: NODE_KEYS,
	deriveLightningKeysFromMnemonic: NODE_KEYS,
	deriveChannelKeys: CHANNEL_KEYS,
	derivePath: EITHER_KEYS,
	deriveHardened: EITHER_KEYS,
	LnCoinType: EITHER_KEYS,
	REGTEST_CHAIN_HASH: 'finalNetworkOf(storage).chainHash',
	BITCOIN_CHAIN_HASH: 'finalNetworkOf(storage).chainHash',
	SIGNET_CHAIN_HASH: 'finalNetworkOf(storage).chainHash',
	TESTNET_CHAIN_HASH: 'finalNetworkOf(storage).chainHash',
	chainHashForNetwork: 'finalNetworkOf(storage).chainHash',
	REGTEST: 'finalNetworkOf(storage).network',
	regtest: 'finalNetworkOf(storage).network',
	mainnetFinalWallets: GATE
};
const WORD = 'the word regtest';
INSTEAD[WORD] = `finalNetworkOf(storage).name, or to refuse a network ${GATE}`;

const HASHES = ['BITCOIN', 'REGTEST', 'SIGNET', 'TESTNET'].map(
	(n): string => n + '_CHAIN_HASH'
);
/** What stays, and why. An entry nothing needs any more fails too. */
const ALLOWED: Record<string, { uses: string[]; why: string }> = {
	'lightning/chain/hashes.ts': {
		uses: HASHES,
		why: 'defines the chain hashes the records take'
	},
	'lightning/channel/channel.ts': {
		uses: Array(3).fill('BITCOIN_CHAIN_HASH'),
		why: 'the chain of an ordinary channel whose node names none'
	},
	'lightning/channel/types.ts': {
		uses: HASHES,
		why: 'exports the chain hashes to the package, for ordinary channels'
	},
	'lightning/storage/final-wallet-format.ts': {
		uses: [WORD],
		why: 'the network names a wallet binding may carry, a public type'
	}
};

interface IUse {
	name: string;
	line: number;
}

/**
 * Each use of a refused name, whatever it was imported as and from where: an
 * import renamed, a namespace, a require. A text that holds the word is one
 * when it has no space, so the sentences of errors and warnings stay.
 */
function uses(text: string): IUse[] {
	const source = ts.createSourceFile(
		'x.ts',
		text,
		ts.ScriptTarget.Latest,
		true
	);
	const found: IUse[] = [];
	const add = (name: string, node: ts.Node): void => {
		const { line } = source.getLineAndCharacterOfPosition(node.getStart());
		found.push({ name, line: line + 1 });
	};
	const visit = (node: ts.Node): void => {
		if (ts.isIdentifier(node)) {
			if (Object.prototype.hasOwnProperty.call(INSTEAD, node.text))
				add(node.text, node);
		} else if (
			ts.isStringLiteralLike(node) ||
			ts.isTemplateHead(node) ||
			ts.isTemplateMiddleOrTemplateTail(node) ||
			node.kind === ts.SyntaxKind.RegularExpressionLiteral
		) {
			const value = (node as ts.LiteralLikeNode).text;
			if (/regtest/i.test(value) && !/\s/.test(value.trim())) add(WORD, node);
			// A member named by a string: keys['deriveChannelKeys'].
			else if (Object.prototype.hasOwnProperty.call(INSTEAD, value))
				add(value, node);
		}
		ts.forEachChild(node, visit);
	};
	visit(source);
	return found;
}

function filesUnder(rel: string): string[] {
	const full = path.join(SRC, rel);
	if (!fs.statSync(full).isDirectory()) return [rel];
	return fs
		.readdirSync(full, { withFileTypes: true })
		.flatMap((e): string[] => {
			const child = path.posix.join(rel, e.name);
			if (e.isDirectory()) return filesUnder(child);
			return e.name.endsWith('.ts') ? [child] : [];
		});
}
const read = (rel: string): string =>
	fs.readFileSync(path.join(SRC, rel), 'utf8');

const advice = (file: string, use: IUse): string =>
	`src/${file}:${use.line} uses ${use.name}. Call ${
		INSTEAD[use.name]
	} instead (src/${RECORDS}).`;

describe('The network of a final wallet is spelled in one file', function () {
	const files = [
		...SCOPE.flatMap(filesUnder),
		...filesUnder('lightning/node').filter((f): boolean => NODE_FILES.test(f))
	].filter((f): boolean => f !== RECORDS);

	it('no final or asset code derives keys, names regtest or takes its chain hash itself', function () {
		expect(files.length, 'files read').to.be.greaterThan(150);
		const refused = files.flatMap((file): string[] => {
			const left = [...(ALLOWED[file]?.uses ?? [])];
			return uses(read(file)).flatMap((use): string[] => {
				const at = left.indexOf(use.name);
				if (at < 0) return [advice(file, use)];
				left.splice(at, 1);
				return [];
			});
		});
		expect(refused.join('\n')).to.equal('');
	});

	it('every exception is still needed', function () {
		for (const [file, { uses: allowed }] of Object.entries(ALLOWED)) {
			const names = uses(read(file)).map((u): string => u.name);
			expect(names.sort(), file).to.deep.equal([...allowed].sort());
		}
	});

	it('no other source reads the constant that opens the gate, or exports the records again', function () {
		for (const file of filesUnder('.')) {
			if (file === RECORDS) continue;
			const text = read(file);
			expect(
				uses(text)
					.filter((u): boolean => u.name === 'mainnetFinalWallets')
					.map((u): string => advice(file, u))
					.join('\n')
			).to.equal('');
			expect(text, file).to.not.match(
				/\bexport\b[^;]*\bfrom\s*['"][^'"]*\/final-wallet-network['"]/
			);
		}
	});

	it('finds a new site however it is written, and says what to call', function () {
		const planted: [string, string][] = [
			[
				"import { deriveChannelKeys } from '../keys/wallet-keys';",
				'deriveChannelKeys'
			],
			[
				"import { deriveLightningKeys as keysOf } from '../keys';",
				'deriveLightningKeys'
			],
			[
				"import * as k from '../keys/wallet-keys';\nk.deriveChannelKeys(root, 1, 2);",
				'deriveChannelKeys'
			],
			[
				"const { deriveLightningKeysFromSeed: f } = require('../keys/wallet-keys');",
				'deriveLightningKeysFromSeed'
			],
			["(await import('../keys'))['deriveChannelKeys'];", 'deriveChannelKeys'],
			["const base = root.derivePath(\"m/1017'/1'/0'\");", 'derivePath'],
			['const coin = LnCoinType.TESTNET;', 'LnCoinType'],
			['layout.chainHash.equals(REGTEST_CHAIN_HASH);', 'REGTEST_CHAIN_HASH'],
			['if (config.network !== Network.REGTEST) throw e;', 'REGTEST'],
			["if (network !== 'regtest') throw e;", WORD],
			['const file = `${dir}/regtest.db`;', WORD],
			["source.electrumNetwork !== 'bitcoinRegtest';", WORD],
			['/^regtest$/.test(network);', WORD],
			['mainnetFinalWallets.enabled = true;', 'mainnetFinalWallets']
		];
		for (const [text, name] of planted) {
			const found = uses(text);
			expect(
				found.map((u): string => u.name),
				text
			).to.deep.equal([name]);
			expect(advice('lightning/storage/new.ts', found[0])).to.include(
				`uses ${name}. Call ${INSTEAD[name]} instead (src/${RECORDS}).`
			);
		}
	});

	it('leaves sentences, types and the record helpers alone', function () {
		for (const text of [
			"throw new Error('Asset splice inclusion requires a regtest or mainnet backend');",
			'// regtest',
			"import type { IChannelKeys } from '../keys/wallet-keys';",
			"import { bip32RootFromSeed } from '../keys/wallet-keys';",
			'finalChannelKeys(finalNetworkOf(storage), root, 1);',
			"const name = 'mainnet';"
		])
			expect(uses(text), text).to.deep.equal([]);
	});
});
