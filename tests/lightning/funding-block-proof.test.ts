/**
 * The proof that a funding is in a block, under the rules for real blocks: a
 * floor of work under each header, links between them, two requests at any
 * depth and a cache in memory. The real blocks (fixtures/mainnet-block-headers.json,
 * which names its source) are proved with mainnet's gate open for the case.
 * What needs a chain of its own runs on regtest under mainnet's rules, which
 * is the same code with regtest's difficulty as the floor.
 */
import { expect } from 'chai';
import sinon from 'sinon';
import { Block, crypto } from 'bitcoinjs-lib';
import type { IAssetSpliceInclusionRecovery } from '../../src/lightning/chain/asset-splice-inclusion';
import { ElectrumBackend } from '../../src/lightning/chain/electrum-backend';
import {
	bindFinalBackend,
	bindFinalNetwork,
	finalNetworkNamed,
	turnOnMainnetRules
} from '../../src/lightning/storage/final-wallet-network';
import { HeaderChain } from './helpers/conversion-two-exits';
import { enterNetwork } from './helpers/final-network';
import {
	altered,
	FundingServer,
	headerAt,
	outcome,
	realBlocks,
	realChain,
	refusing,
	type Answer
} from './helpers/funding-proof-server';

const TX = 'ab'.repeat(31) + 'cd';
const HEIGHT = 101;

const HEADER = 'wrong: Invalid asset splice block header';
const EASY = 'wrong: Asset splice block header claims too little work';
const WORK = 'wrong: Asset splice block header lacks the work it claims';
const LINK =
	'wrong: Asset splice funding block is outside the accepted header chain';
const TIP = 'wrong: Serving peer does not corroborate the accepted splice tip';
const TIP_HASH =
	'wrong: Asset splice tip hash disagrees with the accepted header';
const POSITION = 'wrong: Invalid asset splice transaction proof position';
const BRANCH = 'wrong: Invalid asset splice transaction proof branch';
const ROOT =
	'wrong: Asset splice transaction proof differs from the funding block';
const PAIR =
	'wrong: Asset splice transaction proof passes a 64 byte transaction off as two hashes';
const QUESTION = 'wrong: Invalid or unsupported asset splice funding height';
const NO_HEADER = 'unavailable: Asset splice header unavailable';
const NO_PROOF = 'unavailable: Asset splice transaction proof unavailable';
const SHUT = 'wrong: Asset splice inclusion requires a regtest backend';

/** Time for what is on its way, requests that should not go out included. */
const idle = async (): Promise<void> => {
	for (let n = 0; n < 6; n++) await new Promise((done) => setImmediate(done));
};

class Wallet {
	readonly backend: ElectrumBackend;
	constructor(readonly server: FundingServer) {
		this.backend = new ElectrumBackend(server as never);
	}
	/** How a lookup ends, then the requests since the last one. */
	async ask(
		height = HEIGHT,
		txid = TX,
		recovery?: IAssetSpliceInclusionRecovery
	): Promise<string[]> {
		const end = await outcome(
			this.backend.getAssetSpliceInclusion(txid, height, recovery)
		);
		await idle();
		return [end, ...this.server.requests.splice(0)];
	}
}

/** A regtest wallet under mainnet's rules, with TX `depth` blocks deep at HEIGHT. */
function underRules(depth: number): {
	chain: HeaderChain;
	server: FundingServer;
	wallet: Wallet;
} {
	const chain = new HeaderChain(HEIGHT - 1);
	chain.include(TX, HEIGHT, HEIGHT + depth);
	const server = new FundingServer(chain);
	const wallet = new Wallet(server);
	turnOnMainnetRules(wallet.backend);
	return { chain, server, wallet };
}

/** The two requests that prove TX `depth` blocks deep. */
const both = (depth: number, height = HEIGHT): string[] => [
	`headers ${height} ${Math.min(depth, 144) + 1}`,
	`branch ${height}`
];

/** Another answer in the place of the list of headers. */
const list =
	(change: (headers: string[]) => unknown): Answer =>
	(request, honest): unknown =>
		request.startsWith('headers')
			? change((honest() as { hex: string }).hex.match(/.{160}/g) ?? [])
			: honest();
const inHex = (headers: string[]): object => ({
	count: headers.length,
	hex: headers.join(''),
	max: 2016
});
/** The list with its header at `at` changed. */
const swap = (at: number, change: (hex: string) => string): Answer =>
	list((headers) =>
		inHex(headers.map((hex, i): string => (i === at ? change(hex) : hex)))
	);
/** Another answer in the place of the branch. */
const branch =
	(change: (honest: { merkle: string[]; pos: number }) => unknown): Answer =>
	(request, honest): unknown =>
		request.startsWith('branch')
			? change(honest() as { merkle: string[]; pos: number })
			: honest();

/** A hash as a txid shows it. */
const id = (hash: Buffer): string =>
	Buffer.from(hash).reverse().toString('hex');

/** Transactions of 64 bytes: one input, one output, and 4 bytes of script between the two. */
const SMALL = [0, 1, 2, 3, 4].map(
	(script): Buffer =>
		Buffer.concat([
			Buffer.from('02000000' + '01' + '77'.repeat(36), 'hex'),
			Buffer.from([script, ...Array(script).fill(0x51)]),
			Buffer.from('ffffffff' + '01' + 'e803000000000000', 'hex'),
			Buffer.from([4 - script, ...Array(4 - script).fill(0x51)]),
			Buffer.alloc(4)
		])
);

/**
 * A wallet with `node` beside the coinbase in the tree of the block at HEIGHT,
 * and a server that leads what it is asked for to it, at `pos` past `siblings`.
 */
function overTree(node: Buffer, pos: number, ...siblings: Buffer[]): Wallet {
	const { chain, server, wallet } = underRules(3);
	chain.include(id(node), HEIGHT, HEIGHT + 3);
	const { merkle } = chain.branch(id(node), HEIGHT) as { merkle: string[] };
	server.answer = branch(() => ({
		block_height: HEIGHT,
		pos,
		merkle: [...siblings.map(id), ...merkle]
	}));
	return wallet;
}

describe('The proof of a funding under the rules for real blocks', function () {
	this.timeout(60000);
	let clock: { tick(ms: number): void; restore(): void };
	let shut: (() => void) | undefined;
	beforeEach((): void => {
		clock = sinon.useFakeTimers({
			now: Date.now(),
			toFake: ['Date', 'setTimeout', 'clearTimeout']
		});
	});
	afterEach((): void => {
		clock.restore();
		shut?.();
		shut = undefined;
	});

	describe('over real blocks', () => {
		const { txid, height } = realBlocks.transaction;
		const at = (top: number, network = 'bitcoin'): Wallet =>
			new Wallet(new FundingServer(realChain(top), network));

		it('takes one request for the headers and one for the branch at any depth, across a change of difficulty', async (): Promise<void> => {
			shut = enterNetwork('mainnet');
			for (const depth of [0, 2, 80, 143, 144, 159]) {
				const wallet = at(height + depth);
				expect(await wallet.ask(height, txid)).to.deep.equal([
					`proved ${depth + 1}`,
					...both(depth, height)
				]);
				expect(
					await wallet.backend.getAssetSpliceInclusion(txid, height)
				).to.deep.equal({
					txid,
					blockHash: headerAt(height, realChain(height).hexAt(height)).hash,
					confirmations: depth + 1
				});
			}
		});

		it('has an eighth of the difficulty of block 981,792 as the floor', (): void => {
			const { bits } = Block.fromHex(realChain(981_792).hexAt(981_792));
			// Eight times its target, in the same compact form.
			expect(finalNetworkNamed('mainnet')).to.have.property(
				'headerFloor',
				bits + 7 * (bits & 0xffffff)
			);
		});

		it('is refused while mainnet is shut, and on testnet and signet always', async (): Promise<void> => {
			expect(await at(height).ask(height, txid)).to.deep.equal([SHUT]);
			shut = enterNetwork('mainnet');
			for (const network of ['bitcoinTestnet', 'bitcoinSignet', 'other'])
				expect(
					await at(height, network).ask(height, txid),
					network
				).to.deep.equal([SHUT]);
		});

		it("is refused over another network than the wallet's own", async (): Promise<void> => {
			shut = enterNetwork('mainnet');
			for (const [name, network, end] of [
				['mainnet', 'bitcoin', ['proved 6', ...both(5, height)]],
				['mainnet', 'bitcoinRegtest', [SHUT]],
				['regtest', 'bitcoin', [SHUT]]
			] as const) {
				const wallet = at(height + 5, network);
				const store = {};
				bindFinalNetwork(store, JSON.stringify([6, 'node', name]));
				bindFinalBackend(store, wallet.backend);
				expect(
					await wallet.ask(height, txid),
					`${name} over ${network}`
				).to.deep.equal(end);
			}
		});

		it('refuses a real header from a time of less work than the floor, as the tip and on the way to it', async (): Promise<void> => {
			shut = enterNetwork('mainnet');
			const old = realBlocks.headerOf697535;
			const tip = at(height + 20);
			tip.server.accepted = headerAt(height + 20, old);
			expect(await tip.ask(height, txid)).to.deep.equal([EASY]);
			const way = at(height + 20);
			way.server.answer = swap(7, (): string => old);
			expect(await way.ask(height, txid)).to.deep.equal([
				EASY,
				...both(20, height)
			]);
		});

		it('refuses a coinbase, whose real branch is at position 0', async (): Promise<void> => {
			shut = enterNetwork('mainnet');
			expect(
				await at(height + 5).ask(height, realBlocks.coinbase.txid)
			).to.deep.equal([POSITION, ...both(5, height)]);
		});
	});

	describe('told something wrong', () => {
		/** Each answer with its words at 10 blocks deep and, where they differ, at 200. */
		const cases: Record<string, [Answer, string, string?]> = {
			'a broken link': [
				swap(5, (hex) => altered(hex, (raw) => raw.writeUInt32LE(7, 68))),
				LINK
			],
			'another block for the funding': [
				swap(0, (hex) => altered(hex, (raw) => raw.writeUInt32LE(7, 68))),
				LINK
			],
			'an easy header': [
				swap(5, (hex) =>
					altered(hex, (raw) => raw.writeUInt32LE(0x2100ffff, 72))
				),
				EASY
			],
			'a header without its work': [
				swap(5, (hex) => altered(hex, () => undefined, false)),
				WORK
			],
			'a header that claims no target': [
				swap(5, (hex) => altered(hex, (raw) => raw.writeUInt32LE(0, 72))),
				WORK
			],
			// Without the sign it would be the target of every regtest header.
			'a header that claims a negative target': [
				swap(5, (hex) =>
					altered(hex, (raw) => raw.writeUInt32LE(0x20ffffff, 72))
				),
				WORK
			],
			'headers of the height before': [
				function (this: FundingServer, request, honest): unknown {
					const [, first, count] = request.split(' ').map(Number);
					return request.startsWith('headers')
						? inHex(this.headers(first - 1, count))
						: honest();
				},
				TIP,
				ROOT
			],
			'one header too many': [
				list((headers) => inHex([...headers, headers[0]])),
				HEADER
			],
			'half a header': [
				list((headers) => ({ hex: headers.join('').slice(0, -80) })),
				HEADER
			],
			'headers in capitals': [
				list((headers) => ({ hex: headers.join('').toUpperCase() })),
				HEADER
			],
			'a text for the headers': [list((headers) => headers.join('')), HEADER],
			'a count for the headers': [
				list((headers) => ({ count: headers.length, max: 2016 })),
				HEADER
			],
			'a list of headers with a hole': [
				list((headers) => ({ headers: [...headers.slice(0, -1), null] })),
				HEADER
			],
			'a branch at position 0': [
				branch((honest) => ({ ...honest, pos: 0 })),
				POSITION
			],
			'a branch past its levels': [
				branch((honest) => ({ ...honest, pos: 3 })),
				POSITION
			],
			'a branch of another height': [
				branch((honest) => ({ ...honest, block_height: HEIGHT + 1 })),
				POSITION
			],
			'a broken branch': [
				branch((honest) => ({ ...honest, merkle: ['11'] })),
				BRANCH
			],
			'a wrong branch': [
				branch((honest) => ({ ...honest, merkle: ['11'.repeat(32)] })),
				ROOT
			],
			'a text for the branch': [
				branch(() => 'no branch'),
				'wrong: Asset splice transaction proof unavailable'
			]
		};
		for (const [what, [answer, shallow, deep = shallow]] of Object.entries(
			cases
		))
			it(`refuses ${what}, asks nothing more and keeps nothing`, async (): Promise<void> => {
				for (const [depth, words] of [
					[10, shallow],
					[200, deep]
				] as const) {
					const { server, wallet } = underRules(depth);
					server.answer = answer.bind(server);
					expect(await wallet.ask()).to.deep.equal([words, ...both(depth)]);
					server.answer = undefined;
					clock.tick(30_000);
					expect(await wallet.ask()).to.deep.equal([
						`proved ${depth + 1}`,
						...both(depth)
					]);
				}
			});

		it('refuses a tip that fails the rules before it asks, and keeps what it proved', async (): Promise<void> => {
			const { chain, server, wallet } = underRules(10);
			await wallet.ask();
			const { hex } = chain.tip();
			for (const [what, tip, words] of [
				['no header', { hex: '' }, HEADER],
				['another hash', { hash: 'ee'.repeat(32) }, TIP_HASH],
				[
					'too little work',
					headerAt(
						HEIGHT + 11,
						altered(hex, (raw) => raw.writeUInt32LE(0x2100ffff, 72))
					),
					EASY
				],
				[
					'no work',
					headerAt(
						HEIGHT + 11,
						altered(hex, () => undefined, false)
					),
					WORK
				],
				['a height no header has', { height: 2 ** 32 }, QUESTION]
			] as const) {
				server.accepted = tip;
				expect(await wallet.ask(), what).to.deep.equal([words]);
			}
			server.accepted = undefined;
			expect(await wallet.ask()).to.deep.equal(['proved 11']);
		});

		it('refuses a question that makes no sense', async (): Promise<void> => {
			const { wallet } = underRules(10);
			for (const height of [0, -1, 1.5, HEIGHT + 11, NaN])
				expect(await wallet.ask(height), String(height)).to.deep.equal([
					QUESTION
				]);
			for (const txid of [TX.slice(2), TX.toUpperCase(), ''])
				expect(await wallet.ask(HEIGHT, txid), txid).to.deep.equal([QUESTION]);
		});

		it('refuses a branch that takes a 64 byte transaction for two hashes', async (): Promise<void> => {
			for (const small of SMALL) {
				expect(small.length).to.equal(64);
				// Its second half passes for a transaction one level further down.
				const [before, made] = [small.subarray(0, 32), small.subarray(32)];
				const wallet = overTree(crypto.hash256(small), 3, before);
				expect(await wallet.ask(HEIGHT, id(made))).to.deep.equal([
					PAIR,
					...both(3)
				]);
			}
		});
	});

	it('proves a transaction whatever hash somebody chose to have behind it', async (): Promise<void> => {
		// Who is paid by a funding can vary what follows it in the block until the
		// two hashes read as such a transaction, here the same 64 bytes.
		for (const small of SMALL) {
			const [funding, chosen] = [small.subarray(0, 32), small.subarray(32)];
			const wallet = overTree(crypto.hash256(small), 2, chosen);
			expect(await wallet.ask(HEIGHT, id(funding))).to.deep.equal([
				'proved 4',
				...both(3)
			]);
		}
		// And one level up, behind the hash over the funding and the one before it.
		const before = Buffer.alloc(32);
		const funding = Buffer.from(TX, 'hex').reverse();
		let node: Buffer;
		do {
			before.writeUInt32LE(before.readUInt32LE() + 1);
			node = crypto.hash256(Buffer.concat([before, funding]));
		} while (node[4] !== 1);
		for (const small of SMALL) {
			const chosen = small.subarray(32);
			const top = crypto.hash256(Buffer.concat([node, chosen]));
			const wallet = overTree(top, 5, before, chosen);
			expect(await wallet.ask()).to.deep.equal(['proved 4', ...both(3)]);
		}
	});

	describe('told nothing', () => {
		it('asks one single header where the list is refused, and stops when that is too', async (): Promise<void> => {
			const { server, wallet } = underRules(200);
			const asked = [NO_HEADER, ...both(200), 'header 101'];
			for (const nothing of [
				(): unknown => refusing('unknown method'),
				(): unknown => null
			]) {
				server.answer = (request, honest): unknown =>
					request.startsWith('header') ? nothing() : honest();
				// Not held as a wrong answer is: the next check asks again.
				expect(await wallet.ask()).to.deep.equal(asked);
				expect(await wallet.ask()).to.deep.equal(asked);
			}
		});

		it('is without the proof when the branch is refused or empty', async (): Promise<void> => {
			const { server, wallet } = underRules(10);
			for (const nothing of [
				(): unknown => refusing('not in block'),
				(): unknown => null,
				(): unknown => ({ error: { code: 1, message: 'not in block' } })
			]) {
				server.answer = branch(nothing);
				for (let n = 0; n < 2; n++)
					expect(await wallet.ask()).to.deep.equal([NO_PROOF, ...both(10)]);
			}
		});

		it('sends a server that only errs three requests', async (): Promise<void> => {
			const { server, wallet } = underRules(200);
			server.answer = (): unknown => refusing('excessive resource usage');
			const [end, ...requests] = await wallet.ask();
			expect([NO_HEADER, NO_PROOF]).to.include(end);
			expect(requests.length).to.be.at.most(3);
		});

		it('asks nothing without a connection', async (): Promise<void> => {
			const { server, wallet } = underRules(10);
			server.connectedServer = '';
			expect(await wallet.ask()).to.deep.equal([NO_HEADER]);
		});

		it('finds a server behind the wallet without the headers it lacks', async (): Promise<void> => {
			const { chain, server, wallet } = underRules(5);
			server.accepted = headerAt(
				HEIGHT + 6,
				altered(chain.tip().hex, (raw) =>
					Buffer.from(chain.tip().hash, 'hex').reverse().copy(raw, 4)
				)
			);
			expect(await wallet.ask()).to.deep.equal([
				NO_HEADER,
				...both(6),
				'headers 107 1',
				'header 107'
			]);
		});

		it('waits 30 seconds for each request, and asks nothing after that', async (): Promise<void> => {
			for (const [silent, words, requests] of [
				['headers', NO_HEADER, both(10)],
				['branch', NO_PROOF, both(10)],
				['header 101', NO_HEADER, [...both(10), 'header 101']]
			] as const) {
				const { server, wallet } = underRules(10);
				let late = (): void => undefined;
				server.answer = (request, honest): unknown => {
					if (request.startsWith(silent) && silent !== 'headers')
						return new Promise((done) => (late = (): void => done(honest())));
					if (!request.startsWith('headers')) return honest();
					return silent === 'headers'
						? new Promise((done) => (late = (): void => done(honest())))
						: silent === 'branch'
						? honest()
						: refusing('unknown method');
				};
				let ended = false;
				const asking = wallet.ask().finally(() => (ended = true));
				await idle();
				clock.tick(29_999);
				await idle();
				expect(ended, silent).to.equal(false);
				clock.tick(1);
				expect(await asking, silent).to.deep.equal([words, ...requests]);
				late();
				await idle();
				expect(server.requests, silent).to.deep.equal([]);
			}
			// A limit for each: three lists that take 29 seconds each are read.
			const { server, wallet } = underRules(10);
			server.max = 4;
			const held: (() => void)[] = [];
			server.answer = (request, honest): unknown =>
				request.startsWith('headers')
					? new Promise((done) => held.push((): void => done(honest())))
					: honest();
			const asking = wallet.ask();
			for (let n = 0; n < 3; n++) {
				await idle();
				clock.tick(29_000);
				held.shift()!();
			}
			expect(await asking).to.deep.equal([
				'proved 11',
				...both(10),
				'headers 105 7',
				'headers 109 3'
			]);
		});
	});

	describe('from a server of another kind', () => {
		it('asks for the rest of a short list', async (): Promise<void> => {
			const { server, wallet } = underRules(200);
			server.max = 60;
			expect(await wallet.ask()).to.deep.equal([
				'proved 201',
				...both(200),
				'headers 161 85',
				'headers 221 25'
			]);
		});

		it('reads the list of headers of protocol 1.6', async (): Promise<void> => {
			const { server, wallet } = underRules(10);
			server.answer = list((headers) => ({ count: headers.length, headers }));
			expect(await wallet.ask()).to.deep.equal(['proved 11', ...both(10)]);
		});

		it('reads single headers, 16 at a time after the first, where many are not to be had', async (): Promise<void> => {
			for (const none of [
				(): unknown => refusing('unknown method'),
				(): unknown => null,
				(): unknown => ({ count: 0, hex: '', max: 2016 }),
				(): unknown => ({ count: 0, headers: [], max: 2016 })
			]) {
				const { server, wallet } = underRules(40);
				server.answer = list(none);
				const single = Array.from(
					{ length: 41 },
					(_, i) => `header ${101 + i}`
				);
				expect(await wallet.ask()).to.deep.equal([
					'proved 41',
					...both(40),
					...single
				]);
				expect(server.atOnce).to.equal(16);
			}
		});

		it('checks single headers as it checks a list', async (): Promise<void> => {
			const { chain, server, wallet } = underRules(40);
			for (const [at, hex, words] of [
				[101, altered(chain.hexAt(101), () => undefined, false), WORK],
				[105, chain.hexAt(106), LINK],
				[141, chain.hexAt(140), LINK],
				[120, 'zz', HEADER]
			] as const) {
				server.answer = (request, honest): unknown =>
					request.startsWith('headers')
						? refusing('unknown method')
						: request === `header ${at}`
						? hex
						: honest();
				const [end, ...requests] = await wallet.ask();
				expect(end, String(at)).to.equal(words);
				// The rest of its group is out already, and no other group follows.
				const last = at === 101 ? 101 : Math.min(141, at <= 117 ? 117 : 133);
				expect(requests.at(-1)).to.equal(`header ${at === 141 ? 141 : last}`);
				clock.tick(30_000);
			}
		});

		it('goes on with single headers where a second list fails', async (): Promise<void> => {
			const { server, wallet } = underRules(10);
			server.max = 8;
			server.answer = (request, honest): unknown =>
				request === 'headers 109 3' ? refusing('too often') : honest();
			expect(await wallet.ask()).to.deep.equal([
				'proved 11',
				...both(10),
				'headers 109 3',
				'header 109',
				'header 110',
				'header 111'
			]);
		});
	});

	it('ends without another request once the tip or the server moves', async (): Promise<void> => {
		const changes: Record<
			string,
			(w: ReturnType<typeof underRules>) => unknown
		> = {
			'a new block': ({ chain }) => chain.extend(HEIGHT + 41),
			'a replaced tip': ({ chain }) => chain.remine(HEIGHT + 40),
			'another server': ({ server }) => (server.connectedServer = 'two|tcp|1'),
			'no server': ({ server }) => (server.connectedServer = ''),
			'another client': ({ wallet, chain }) =>
				wallet.backend.setElectrum(new FundingServer(chain) as never)
		};
		for (const [what, change] of Object.entries(changes))
			for (const [stage, last] of [
				['headers', 'branch 101'],
				['branch', 'branch 101'],
				['header 101', 'header 101'],
				['header 110', 'header 117'],
				['header 141', 'header 141']
			])
				for (const late of [false, true]) {
					const w = underRules(40);
					w.server.answer = (request, honest): unknown => {
						const before = honest();
						if (request.startsWith(stage)) change(w);
						// Single headers are asked for only where the list is refused.
						if (request.startsWith('headers') && stage.startsWith('header '))
							return refusing('unknown method');
						return late ? honest() : before;
					};
					const [end, ...requests] = await w.wallet.ask();
					expect(
						[end, requests.at(-1)],
						`${what} ${late ? 'before' : 'after'} the answer to ${stage}`
					).to.deep.equal(['moved', last]);
				}
	});

	describe('kept in memory', () => {
		it('costs two requests at any depth, and none again nor after a block', async (): Promise<void> => {
			for (const depth of [10, 2016, 50_000]) {
				const { chain, wallet } = underRules(depth);
				expect(await wallet.ask()).to.deep.equal([
					`proved ${depth + 1}`,
					...both(depth)
				]);
				expect(await wallet.ask()).to.deep.equal([`proved ${depth + 1}`]);
				chain.extend(HEIGHT + depth + 1);
				expect(await wallet.ask()).to.deep.equal([`proved ${depth + 2}`]);
			}
		});

		it('is one proof for all who ask at once, and another at a new tip', async (): Promise<void> => {
			const { chain, server, wallet } = underRules(10);
			expect(
				await Promise.all([wallet.ask(), wallet.ask(), wallet.ask()])
			).to.deep.equal([
				['proved 11', ...both(10)],
				['proved 11'],
				['proved 11']
			]);

			const other = underRules(10);
			const first = outcome(
				other.wallet.backend.getAssetSpliceInclusion(TX, HEIGHT)
			);
			other.chain.extend(HEIGHT + 11);
			const second = outcome(
				other.wallet.backend.getAssetSpliceInclusion(TX, HEIGHT)
			);
			expect(await Promise.all([first, second])).to.deep.equal([
				'moved',
				'proved 12'
			]);
			expect(other.server.requests).to.deep.equal([...both(10), ...both(11)]);

			// Asked for at two heights, one transaction has two proofs.
			chain.extend(HEIGHT + 11);
			server.answer = branch(() => null);
			expect(await wallet.ask(HEIGHT + 1)).to.deep.equal([
				NO_PROOF,
				...both(10, HEIGHT + 1)
			]);
		});

		it('is dropped less than 144 blocks deep by a tip that does not link, and stays from there on', async (): Promise<void> => {
			const top = HEIGHT + 144;
			const changes: Record<
				string,
				(w: ReturnType<typeof underRules>) => number
			> = {
				'a replaced tip': ({ chain }) => {
					chain.remine(top);
					return 0;
				},
				'a tip rolled back': ({ chain, server }) => {
					server.accepted = headerAt(top - 1, chain.hexAt(top - 1));
					return -1;
				},
				'two blocks at once': ({ chain }) => {
					chain.extend(top + 2);
					return 2;
				}
			};
			for (const [what, change] of Object.entries(changes)) {
				const w = underRules(144);
				const fundings = [144, 143, 3].map((depth): [string, number] => [
					depth === 144 ? TX : crypto.sha256(Buffer.of(depth)).toString('hex'),
					depth
				]);
				for (const [txid, depth] of fundings)
					w.chain.include(txid, top - depth, top);
				for (const [txid, depth] of fundings)
					expect(await w.wallet.ask(top - depth, txid), what).to.deep.equal([
						`proved ${depth + 1}`,
						...both(depth, top - depth)
					]);
				const moved = change(w);
				for (const [txid, depth] of fundings)
					expect(
						await w.wallet.ask(top - depth, txid),
						`${what}, ${depth} deep`
					).to.deep.equal([
						`proved ${depth + moved + 1}`,
						...(depth === 144 ? [] : both(depth + moved, top - depth))
					]);
			}
		});

		it('is not kept by a tip that links but names another height', async (): Promise<void> => {
			const { chain, server, wallet } = underRules(10);
			await wallet.ask();
			chain.extend(HEIGHT + 11);
			server.accepted = { height: HEIGHT + 12 };
			expect(await wallet.ask()).to.deep.equal([
				NO_HEADER,
				...both(12),
				'headers 113 1',
				'header 113'
			]);
		});

		it('counts the blocks that linked since it was made', async (): Promise<void> => {
			for (const [linked, kept] of [
				[43, false],
				[44, true]
			] as const) {
				const { chain, server, wallet } = underRules(100);
				const top = HEIGHT + 100 + linked;
				await wallet.ask();
				for (let height = HEIGHT + 101; height <= top; height++) {
					chain.extend(height);
					expect(await wallet.ask()).to.deep.equal([
						`proved ${height - HEIGHT + 1}`
					]);
				}
				chain.remine(top);
				expect(await wallet.ask(), String(linked)).to.deep.equal([
					`proved ${101 + linked}`,
					...(kept ? [] : both(143))
				]);
				if (!kept) continue;
				// Deep once is deep for good: also after a tip 143 blocks over it,
				// which is then replaced itself.
				const rolledBack = async (): Promise<string[]> => {
					server.accepted = headerAt(top - 1, chain.hexAt(top - 1));
					return wallet.ask();
				};
				expect(await rolledBack()).to.deep.equal(['proved 144']);
				chain.remine(top - 1);
				expect(await rolledBack()).to.deep.equal(['proved 144']);
			}
		});

		it('names the block that a replaced one put the transaction in', async (): Promise<void> => {
			const { chain, wallet } = underRules(3);
			const block = async (): Promise<string> =>
				(await wallet.backend.getAssetSpliceInclusion(TX, HEIGHT)).blockHash;
			const before = await block();
			expect(before).to.equal(chain.hashAt(HEIGHT));
			chain.remine(HEIGHT);
			const after = await block();
			expect(after).to.equal(chain.hashAt(HEIGHT)).and.not.equal(before);
			chain.vanish(TX);
			expect(await wallet.ask()).to.include(NO_PROOF);
		});

		it('stands under a change of server while the tip does', async (): Promise<void> => {
			const { chain, server, wallet } = underRules(10);
			await wallet.ask();
			server.connectedServer = 'two.example|ssl|50002';
			expect(await wallet.ask()).to.deep.equal(['proved 11']);
			const next = new FundingServer(chain);
			next.connectedServer = 'three.example|ssl|50002';
			wallet.backend.setElectrum(next as never);
			chain.extend(HEIGHT + 11);
			expect(await wallet.ask()).to.deep.equal(['proved 12']);
			chain.remine(HEIGHT + 11);
			expect(await wallet.ask()).to.deep.equal(['proved 12']);
			expect(next.requests).to.deep.equal(both(11));
		});

		it('holds 256 of 300 fundings, and gives the place of one unasked for 10 minutes to another', async (): Promise<void> => {
			const chain = new HeaderChain(HEIGHT - 1);
			const heights = Array.from({ length: 300 }, (_, i): number => HEIGHT + i);
			const txid = (height: number): string =>
				crypto.sha256(Buffer.from('funding ' + height)).toString('hex');
			for (const height of heights) chain.include(txid(height), height);
			chain.extend(HEIGHT + 302);
			const server = new FundingServer(chain);
			const wallet = new Wallet(server);
			turnOnMainnetRules(wallet.backend);
			const round = async (of = heights): Promise<number> => {
				const ends = await Promise.all(
					of.map((h) =>
						outcome(wallet.backend.getAssetSpliceInclusion(txid(h), h))
					)
				);
				expect(ends).to.deep.equal(
					of.map((h): string => `proved ${chain.tipHeight - h + 1}`)
				);
				return server.requests.splice(0).length;
			};
			expect(await round()).to.equal(600);
			expect(await round()).to.equal(88);
			chain.extend(chain.tipHeight + 1);
			expect(await round()).to.equal(88);
			// 100 channels close, the first ones asked for.
			const left = heights.slice(100);
			clock.tick(600_000);
			expect(await round(left)).to.equal(88);
			clock.tick(1);
			expect(await round(left)).to.equal(88);
			expect(await round(left)).to.equal(0);
		});
	});

	it('takes nothing from a journal and writes nothing to one', async (): Promise<void> => {
		const { wallet } = underRules(2500);
		const store = new Proxy(
			{},
			{
				get: (_, name): never => {
					throw new Error('The proof read ' + String(name));
				}
			}
		);
		expect(
			await wallet.ask(HEIGHT, TX, {
				store: store as never,
				channelId: '01'.repeat(32),
				finalDigest: 'f1'.repeat(32)
			})
		).to.deep.equal(['proved 2501', ...both(2500)]);
	});

	describe('after a wrong answer', () => {
		it('asks the same server again after 30 seconds or at a new tip', async (): Promise<void> => {
			const { chain, server, wallet } = underRules(10);
			server.answer = branch((honest) => ({ ...honest, pos: 0 }));
			expect(await wallet.ask()).to.deep.equal([POSITION, ...both(10)]);
			clock.tick(29_999);
			expect(await wallet.ask()).to.deep.equal([POSITION]);
			clock.tick(1);
			expect(await wallet.ask()).to.deep.equal([POSITION, ...both(10)]);
			clock.tick(30_000);
			expect(await wallet.ask()).to.deep.equal([POSITION, ...both(10)]);
			chain.extend(HEIGHT + 11);
			expect(await wallet.ask()).to.deep.equal([POSITION, ...both(11)]);
		});

		it('takes no new tip or height for a reason to ask once a second one was wrong too', async (): Promise<void> => {
			for (const moves of ['tip', 'height']) {
				const { chain, server, wallet } = underRules(60);
				server.answer = (request, honest): unknown => {
					const [what, height] = request.split(' ');
					return what === 'branch'
						? { block_height: Number(height), pos: 0, merkle: [TX] }
						: honest();
				};
				let requests = 0;
				for (let n = 0; n < 50; n++) {
					const [end, ...sent] = await wallet.ask(
						moves === 'height' ? HEIGHT + n : HEIGHT
					);
					expect(end).to.equal(POSITION);
					requests += sent.length;
					if (moves === 'tip') chain.extend(chain.tipHeight + 1);
					clock.tick(100);
				}
				expect(requests, moves).to.equal(4);
				clock.tick(30_000);
				server.answer = undefined;
				expect((await wallet.ask())[0]).to.equal(
					`proved ${chain.tipHeight - HEIGHT + 1}`
				);
			}
		});

		it('asks another server at once, and for another funding too', async (): Promise<void> => {
			const { chain, server, wallet } = underRules(10);
			const other = 'cd'.repeat(32);
			chain.include(other, HEIGHT + 2, HEIGHT + 10);
			server.answer = branch((honest) => ({ ...honest, pos: 0 }));
			await wallet.ask();
			server.answer = undefined;
			expect(await wallet.ask(HEIGHT + 2, other)).to.deep.equal([
				'proved 9',
				...both(8, HEIGHT + 2)
			]);
			expect(await wallet.ask()).to.deep.equal([POSITION]);
			server.connectedServer = 'two.example|ssl|50002';
			expect(await wallet.ask()).to.deep.equal(['proved 11', ...both(10)]);
		});
	});
});
