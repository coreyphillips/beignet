/**
 * Whether blocks are in the chain the wallet follows, as the wallet host asks
 * the node for the blocks of its own proofs. The host takes units out of a
 * balance on `wrong` and counts them on `proved`, so nothing that a server
 * makes up may come out as the second, and nothing at all that it sends or
 * withholds as the first.
 *
 * The rules are those of funding-block-proof.test.ts, under which regtest runs
 * here with its own difficulty as the floor.
 */
import { expect } from 'chai';
import crypto from 'crypto';
import sinon from 'sinon';
import type {
	BlockAnswer,
	IBlockQuestion
} from '../../src/lightning/chain/block-proof';
import { ElectrumBackend } from '../../src/lightning/chain/electrum-backend';
import { AUXILIARY_CHANNELS_API } from '../../src/lightning/channel/auxiliary-api';
import { getPublicKey } from '../../src/lightning/crypto/ecdh';
import { Network } from '../../src/lightning/invoice/types';
import { LightningNode } from '../../src/lightning/node/lightning-node';
import {
	bindFinalBackend,
	bindFinalNetwork,
	turnOnMainnetRules
} from '../../src/lightning/storage/final-wallet-network';
import type { IHeader } from '../../src/types/electrum';
import { HeaderChain } from './helpers/conversion-two-exits';
import { enterNetwork, named } from './helpers/final-network';
import {
	altered,
	FundingServer,
	headerAt,
	idle,
	inHex,
	list,
	outcome,
	realBlocks,
	realChain,
	refusing,
	swap,
	type Answer,
	type IChainSource
} from './helpers/funding-proof-server';

const TX = 'ab'.repeat(31) + 'cd';
const HEIGHT = 101;
const OTHER = 'unavailable, other block';
/** After a count: 144 links are shown, and they end before the tip. */
const FAR = ', tip not reached';

/** Another block over the same parent, with the work of any other. */
const remade = (hex: string): string =>
	altered(hex, (raw) => raw.writeUInt32LE(7, 40));

const inShort = (answer: BlockAnswer): string => {
	if (answer.status === 'proved')
		return `proved ${answer.confirmations}${answer.reachesTip ? '' : FAR}`;
	expect(answer.reason).to.be.a('string').and.not.equal('');
	return answer.status === 'unavailable' && answer.otherBlock
		? OTHER
		: answer.status;
};

class Host {
	readonly backend: ElectrumBackend;
	constructor(
		readonly server: FundingServer,
		readonly chain: IChainSource = server.chain
	) {
		this.backend = new ElectrumBackend(server as never);
	}
	/** The chain's own block at a height, as a question. */
	at(height: number): IBlockQuestion {
		return { header: Buffer.from(this.chain.hexAt(height), 'hex'), height };
	}
	/** A block that no chain has, at a height. */
	madeUp(height: number): IBlockQuestion {
		const hex = remade(this.chain.hexAt(height));
		return { header: Buffer.from(hex, 'hex'), height };
	}
	/** The answers in short, then the requests since the last time. */
	async ask(...blocks: (number | IBlockQuestion)[]): Promise<string[]> {
		const answers = await this.backend.proveBlocks(
			blocks.map((b) => (typeof b === 'number' ? this.at(b) : b))
		);
		await idle();
		return [...answers.map(inShort), ...this.server.requests.splice(0)];
	}
}

/** A regtest wallet under the rules, with HEIGHT `depth` blocks deep. */
function underRules(depth: number): {
	chain: HeaderChain;
	server: FundingServer;
	host: Host;
} {
	const chain = new HeaderChain(HEIGHT - 1);
	chain.include(TX, HEIGHT, HEIGHT + depth);
	const server = new FundingServer(chain);
	const host = new Host(server);
	turnOnMainnetRules(named(host.backend));
	return { chain, server, host };
}

/** The one request for a block `depth` deep. */
const list1 = (depth: number, height = HEIGHT): string =>
	`headers ${height} ${Math.min(depth, 144) + 1}`;

describe('Whether a block is real, for the wallet host', function () {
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

	/** Runs the clock until `work` is done: its result, and the time it took. */
	const timed = async <T>(work: Promise<T>): Promise<[T, number]> => {
		const begun = Date.now();
		let done = false;
		void work.finally(() => (done = true));
		for (await idle(); !done; await idle()) clock.tick(50);
		return [await work, Date.now() - begun];
	};
	const after = <T>(ms: number, answer: () => T): Promise<T> =>
		new Promise((done) => {
			setTimeout(() => done(answer()), ms);
		});

	describe('over real blocks', () => {
		const { height } = realBlocks.transaction;
		const real = (top: number, network = 'bitcoin'): Host =>
			new Host(new FundingServer(realChain(top), network));

		it('proves a block at any depth by one request, up to the tip or 144 deep', async (): Promise<void> => {
			shut = enterNetwork('mainnet');
			for (const depth of [0, 2, 80, 143, 144, 145, 159])
				expect(await real(height + depth).ask(height)).to.deep.equal([
					`proved ${depth + 1}${depth > 144 ? FAR : ''}`,
					list1(depth, height)
				]);
		});

		it('takes the work of every block since taproot for enough, and of one from before the floor for none', async (): Promise<void> => {
			shut = enterNetwork('mainnet');
			const host = real(height);
			const { headerOf711648, headerOf697535 } = realBlocks;
			expect(headerAt(711_648, headerOf711648).hash).to.equal(
				'0000000000000000000c85eb12ec078d2e9924ca905780e0312443699fa631fc'
			);
			const question = (hex: string, at: number): IBlockQuestion => ({
				header: Buffer.from(hex, 'hex'),
				height: at
			});
			// Asked for, so its own header passed. This server lacks it.
			expect(await host.ask(question(headerOf711648, 711_648))).to.deep.equal([
				'unavailable',
				list1(144, 711_648)
			]);
			expect(await host.ask(question(headerOf697535, 697_535))).to.deep.equal([
				'wrong'
			]);
		});

		it('answers only where the rules for real blocks run, and says beforehand whether it does', async (): Promise<void> => {
			expect(underRules(5).host.backend.provesBlocks()).to.equal(true);
			const block = real(height).at(height);
			const answers = async (
				host: Host,
				question: IBlockQuestion
			): Promise<unknown[]> => [
				host.backend.provesBlocks(),
				...(await host.ask(question))
			];
			const no = [false, 'unavailable'];
			const yes = [true, 'proved 6', list1(5, height)];
			expect(await answers(real(height + 5), block), 'shut').to.deep.equal(no);
			shut = enterNetwork('mainnet');
			expect(await answers(real(height + 5), block), 'open').to.deep.equal(yes);
			for (const network of ['bitcoinTestnet', 'bitcoinSignet', 'other'])
				expect(
					await answers(real(height + 5, network), block),
					network
				).to.deep.equal(no);
			for (const [name, network, end] of [
				['mainnet', 'bitcoin', yes],
				['mainnet', 'bitcoinRegtest', no],
				['regtest', 'bitcoin', no],
				['regtest', 'bitcoinRegtest', no]
			] as const) {
				const host = real(height + 5, network);
				const store = {};
				bindFinalNetwork(store, JSON.stringify([6, 'node', name]));
				bindFinalBackend(store, host.backend);
				expect(
					await answers(host, block),
					`${name} over ${network}`
				).to.deep.equal(end);
			}
		});
	});

	describe('told something wrong', () => {
		/** What a server can send in the place of the honest list. */
		const lies: Record<string, Answer> = {
			'a broken link': swap(5, remade),
			'a made-up block for the one asked about': swap(0, remade),
			'an easy header': swap(5, (hex) =>
				altered(hex, (raw) => raw.writeUInt32LE(0x2100ffff, 72))
			),
			'a header without its work': swap(5, (hex) =>
				altered(hex, () => undefined, false)
			),
			'a header that claims no target': swap(5, (hex) =>
				altered(hex, (raw) => raw.writeUInt32LE(0, 72))
			),
			'a header that claims a negative target': swap(5, (hex) =>
				altered(hex, (raw) => raw.writeUInt32LE(0x20ffffff, 72))
			),
			'the headers of the height before': function (
				this: FundingServer,
				request
			): unknown {
				const [, first, count] = request.split(' ').map(Number);
				return inHex(this.headers(first - 1, count));
			},
			'a chain of its own': (request): unknown => {
				const [, first, count] = request.split(' ').map(Number);
				const own = new HeaderChain(first);
				own.extend(first + count - 1);
				return inHex(
					Array.from({ length: count }, (_, i) => own.hexAt(first + i))
				);
			},
			'one header too many': list((headers) => inHex([...headers, headers[0]])),
			'half a header': list((headers) => ({
				hex: headers.join('').slice(0, -80)
			})),
			'headers in capitals': list((headers) => ({
				hex: headers.join('').toUpperCase()
			})),
			'a text for the headers': list((headers) => headers.join('')),
			'a count for the headers': list((headers) => ({
				count: headers.length
			})),
			'a list of headers with a hole': list((headers) => ({
				headers: [...headers.slice(0, -1), null]
			}))
		};
		/** Headers that link, and have their work, up to a tip that only a deep block's list leaves out. */
		const linked = ['the headers of the height before', 'a chain of its own'];
		for (const [what, lie] of Object.entries(lies))
			it(`takes ${what} for no answer, about a real block and a made-up one`, async (): Promise<void> => {
				for (const depth of [10, 200])
					for (const made of [false, true]) {
						const { server, host } = underRules(depth);
						const block = made ? host.madeUp(HEIGHT) : host.at(HEIGHT);
						server.answer = lie.bind(server);
						const [answer, ...requests] = await host.ask(block);
						expect(answer, `${depth} deep`).to.equal(
							depth === 200 && linked.includes(what) ? OTHER : 'unavailable'
						);
						expect(requests).to.deep.equal([list1(depth)]);
						// Nothing of it is kept.
						server.answer = undefined;
						expect(await host.ask(HEIGHT)).to.deep.equal([
							`proved ${depth + 1}${depth > 144 ? FAR : ''}`,
							list1(depth)
						]);
					}
			});

		it('takes a list that ends at another tip for no answer', async (): Promise<void> => {
			for (const depth of [0, 10, 144]) {
				const { server, host } = underRules(depth);
				server.answer = list((headers) =>
					inHex([...headers.slice(0, -1), remade(headers.at(-1)!)])
				);
				expect(
					await host.ask(HEIGHT, host.madeUp(HEIGHT)),
					`${depth} deep`
				).to.deep.equal(['unavailable', 'unavailable', list1(depth)]);
			}
		});

		it('says that another block is at the height, at any depth, and calls none wrong for it', async (): Promise<void> => {
			for (const depth of [0, 3, 144, 145, 200]) {
				const { host } = underRules(depth);
				for (let n = 0; n < 2; n++)
					expect(
						await host.ask(host.madeUp(HEIGHT)),
						`${depth} deep`
					).to.deep.equal([OTHER, list1(depth)]);
			}
			// A real block that is asked for at the height of another.
			const { host } = underRules(10);
			expect(
				await host.ask({ ...host.at(HEIGHT), height: HEIGHT + 1 })
			).to.deep.equal([OTHER, list1(9, HEIGHT + 1)]);
		});

		it('calls no real block wrong over a server that numbers all its blocks one off', async (): Promise<void> => {
			for (const depth of [10, 200])
				for (const off of [1, -1]) {
					const { chain, server, host } = underRules(depth);
					server.accepted = { height: chain.tip().height + off };
					server.answer = (request): unknown => {
						const [, first, count] = request.split(' ').map(Number);
						return inHex(server.headers(first - off, count));
					};
					// Every header is real, and up to 144 deep they link to the tip.
					expect((await host.ask(HEIGHT))[0]).to.equal(OTHER);
					expect(
						(await host.ask({ ...host.at(HEIGHT), height: HEIGHT + off }))[0]
					).to.equal(`proved ${depth + 1}${depth > 144 ? FAR : ''}`);
				}
		});

		it('calls a question wrong that does not hold by itself, and asks nothing for it', async (): Promise<void> => {
			const { host } = underRules(10);
			const { header } = host.at(HEIGHT);
			const hex = header.toString('hex');
			const as = (raw: string): IBlockQuestion => ({
				header: Buffer.from(raw, 'hex'),
				height: HEIGHT
			});
			for (const [what, question] of Object.entries({
				'too little work claimed': as(
					altered(hex, (raw) => raw.writeUInt32LE(0x2100ffff, 72))
				),
				'its work not done': as(altered(hex, () => undefined, false)),
				'no target': as(altered(hex, (raw) => raw.writeUInt32LE(0, 72))),
				'79 bytes': as(hex.slice(2)),
				'81 bytes': as(hex + '00'),
				'no bytes': as(''),
				'no height': { header, height: NaN },
				'height 0': { header, height: 0 },
				'a height below 0': { header, height: -1 },
				'half a height': { header, height: HEIGHT + 0.5 }
			}))
				expect(await host.ask(question, HEIGHT), what).to.deep.equal([
					'wrong',
					'proved 11',
					...(what === 'too little work claimed' ? [list1(10)] : [])
				]);
		});

		it('ends a call with a hole in its list, and has an answer for the block beside it later', async (): Promise<void> => {
			const { host } = underRules(10);
			const hole = undefined as unknown as IBlockQuestion;
			const end = await host.ask(HEIGHT, hole).catch((error) => error);
			expect(end).to.be.an.instanceOf(TypeError);
			expect(await host.ask(HEIGHT)).to.deep.equal(['proved 11', list1(10)]);
		});

		it('keeps the answers that a broken list still proves, and no other', async (): Promise<void> => {
			const { server, host } = underRules(400);
			// Three blocks in one list, which breaks after the second's 144 links.
			server.answer = swap(250, remade);
			const [low, middle, high] = [HEIGHT, HEIGHT + 100, HEIGHT + 200];
			expect(
				await host.ask(high, host.madeUp(middle), middle, low)
			).to.deep.equal([
				'unavailable',
				OTHER,
				`proved 301${FAR}`,
				`proved 401${FAR}`,
				`headers ${low} ${high + 144 - low + 1}`
			]);
		});
	});

	describe('told nothing', () => {
		it('is without an answer, and asks again the next time', async (): Promise<void> => {
			for (const [what, nothing] of Object.entries<Answer>({
				'an error': () => refusing('excessive resource usage'),
				'a lost connection': () => refusing('close connect'),
				'no result': () => null,
				'no list': () => undefined,
				'an empty list': () => inHex([]),
				'an empty list of protocol 1.6': () => ({ count: 0, headers: [] })
			}))
				for (const depth of [10, 200]) {
					const { server, host } = underRules(depth);
					server.answer = nothing;
					expect(await host.ask(HEIGHT), what).to.deep.equal([
						'unavailable',
						list1(depth)
					]);
					server.answer = undefined;
					expect((await host.ask(HEIGHT))[0], what).to.match(/^proved/);
				}
		});

		it('asks for the rest of a short list, also in the form of protocol 1.6', async (): Promise<void> => {
			const { server, host } = underRules(200);
			server.max = 60;
			server.answer = list((headers) => ({ headers }));
			expect(await host.ask(HEIGHT)).to.deep.equal([
				`proved 201${FAR}`,
				list1(200),
				'headers 161 85',
				'headers 221 25'
			]);
		});

		it('has what a list showed before it broke off', async (): Promise<void> => {
			const { server, host } = underRules(400);
			server.max = 200;
			server.answer = (request, honest): unknown =>
				request === `headers ${HEIGHT} 345` ? honest() : null;
			expect(await host.ask(HEIGHT, HEIGHT + 200)).to.deep.equal([
				`proved 401${FAR}`,
				'unavailable',
				`headers ${HEIGHT} 345`,
				`headers ${HEIGHT + 200} 145`
			]);
		});

		it('waits 30 seconds for a list, in however many parts it comes', async (): Promise<void> => {
			const silent = underRules(10);
			let late = (): void => undefined;
			silent.server.answer = (_, honest): unknown =>
				new Promise((done) => (late = (): void => done(honest())));
			let ended = false;
			const asking = silent.host.ask(HEIGHT).finally(() => (ended = true));
			await idle();
			clock.tick(29_999);
			await idle();
			expect(ended).to.equal(false);
			clock.tick(1);
			expect(await asking).to.deep.equal(['unavailable', list1(10)]);
			late();
			await idle();
			expect(silent.server.requests).to.deep.equal([]);

			const { server, host } = underRules(200);
			server.max = 1;
			server.answer = (_, honest): unknown => after(4_000, honest);
			const [[answer], ms] = await timed(
				host.backend.proveBlocks([host.at(HEIGHT)])
			);
			expect([inShort(answer), server.requests.length, ms]).to.deep.equal([
				'unavailable',
				8,
				30_000
			]);
		});

		it('takes no answer across a change of server', async (): Promise<void> => {
			for (const [what, change] of Object.entries<
				(w: ReturnType<typeof underRules>) => unknown
			>({
				'another server': ({ server }) =>
					(server.connectedServer = 'two|tcp|1'),
				'no server': ({ server }) => (server.connectedServer = ''),
				'another client': ({ host, chain }) =>
					host.backend.setElectrum(new FundingServer(chain) as never)
			})) {
				const w = underRules(10);
				w.server.answer = (_, honest): unknown => {
					change(w);
					return honest();
				};
				expect(await w.host.ask(HEIGHT), what).to.deep.equal([
					'unavailable',
					list1(10)
				]);
			}
		});

		it('says so at once before a tip is accepted, without a server, and for a height above the tip', async (): Promise<void> => {
			const { chain, server, host } = underRules(10);
			const { height, hex } = chain.tip();
			const above = { ...host.at(HEIGHT), height: height + 1 };
			expect(await host.ask(above)).to.deep.equal(['unavailable']);
			for (const [what, tip] of Object.entries<Partial<IHeader>>({
				'no tip': { height: 0, hash: '', hex: '' },
				'another hash': { hash: 'ee'.repeat(32) },
				'no height': { height: NaN },
				'too little work': headerAt(
					height,
					altered(hex, (raw) => raw.writeUInt32LE(0x2100ffff, 72))
				)
			})) {
				server.accepted = tip;
				// Nor is a header with as little work as that tip's wrong then.
				const easy = altered(chain.hexAt(HEIGHT), (raw) =>
					raw.writeUInt32LE(0x2100ffff, 72)
				);
				expect(
					await host.ask(HEIGHT, {
						header: Buffer.from(easy, 'hex'),
						height: HEIGHT
					}),
					what
				).to.deep.equal(['unavailable', 'unavailable']);
			}
			server.accepted = undefined;
			server.connectedServer = '';
			expect(await host.ask(HEIGHT)).to.deep.equal(['unavailable']);
		});
	});

	describe('under a tip that moves', () => {
		/**
		 * A block less than 144 deep, a made-up one beside it, one that was kept
		 * before and a deep one, whose list is held back until `change` is made.
		 */
		const during = async (
			change: (w: ReturnType<typeof underRules>) => void
		): Promise<string[]> => {
			const w = underRules(2000);
			const shallow = HEIGHT + 1997;
			expect((await w.host.ask(shallow + 1))[0]).to.equal('proved 3');
			let release = (): void => undefined;
			w.server.answer = (request, honest): unknown =>
				request === list1(2000)
					? new Promise((done) => (release = (): void => done(honest())))
					: honest();
			const asking = w.host.ask(
				shallow,
				w.host.madeUp(shallow),
				shallow + 1,
				HEIGHT
			);
			await idle();
			change(w);
			release();
			return (await asking).slice(0, 4);
		};

		it('counts from the tip at the end of the call where that builds on the last', async (): Promise<void> => {
			expect(
				await during(({ chain }) => chain.extend(HEIGHT + 2001))
			).to.deep.equal(['proved 5', OTHER, 'proved 4', `proved 2002${FAR}`]);
		});

		it('has no answer for a block less than 144 deep under any other', async (): Promise<void> => {
			for (const [what, change, moved] of [
				['a replaced tip', ({ chain }): void => chain.remine(HEIGHT + 2000), 0],
				[
					'a tip rolled back',
					({ chain, server }): void => {
						server.accepted = headerAt(
							HEIGHT + 1999,
							chain.hexAt(HEIGHT + 1999)
						);
					},
					-1
				],
				[
					'two blocks at once',
					({ chain }): void => chain.extend(HEIGHT + 2002),
					2
				]
			] as [string, Parameters<typeof during>[0], number][])
				expect(await during(change), what).to.deep.equal([
					'unavailable',
					OTHER,
					'unavailable',
					`proved ${2001 + moved}${FAR}`
				]);
		});

		it('has no answer for a deep block that the tip fell below, nor once the tip fails the rules', async (): Promise<void> => {
			for (const [what, fall] of Object.entries<
				(chain: HeaderChain) => Partial<IHeader>
			>({
				'the header before it': (chain) =>
					headerAt(HEIGHT - 1, chain.hexAt(HEIGHT - 1)),
				'no tip': () => ({ height: 0, hash: '', hex: '' }),
				'too little work': (chain) =>
					headerAt(
						HEIGHT + 200,
						altered(chain.tip().hex, (raw) => raw.writeUInt32LE(0x2100ffff, 72))
					)
			})) {
				const { chain, server, host } = underRules(200);
				server.answer = (_, honest): unknown => {
					const before = honest();
					server.accepted = fall(chain);
					return before;
				};
				expect(await host.ask(HEIGHT), what).to.deep.equal([
					'unavailable',
					list1(200)
				]);
			}
		});

		it('takes a list that ends at the tip it was asked under, unless that was replaced', async (): Promise<void> => {
			for (const [change, answers] of [
				[
					({ chain }): void => chain.extend(HEIGHT + 11),
					['proved 12', OTHER, list1(10)]
				],
				[
					({ chain }): void => chain.remine(HEIGHT + 10),
					['unavailable', 'unavailable', list1(10)]
				]
			] as [(w: ReturnType<typeof underRules>) => void, string[]][])
				for (const late of [false, true]) {
					const w = underRules(10);
					w.server.answer = (_, honest): unknown => {
						const before = honest();
						change(w);
						return late ? honest() : before;
					};
					const { host } = w;
					expect(await host.ask(HEIGHT, host.madeUp(HEIGHT))).to.deep.equal(
						answers
					);
				}
		});

		it('says only of the tip a block is linked to that its headers reach it', async (): Promise<void> => {
			const { chain, server, host } = underRules(144);
			const top = HEIGHT + 144;
			// The tip is replaced while the list is on its way.
			server.answer = (_, honest): unknown => {
				const before = honest();
				chain.remine(top);
				return before;
			};
			expect((await host.ask(HEIGHT))[0]).to.equal(`proved 145${FAR}`);
			server.answer = undefined;
			expect((await host.ask(HEIGHT + 1))[0]).to.equal('proved 144');
			// It is 144 deep after the next one, and then the server skips one.
			chain.extend(top + 1);
			expect((await host.ask(HEIGHT + 1))[0]).to.equal('proved 145');
			chain.extend(top + 3);
			expect(await host.ask(HEIGHT + 1)).to.deep.equal([`proved 147${FAR}`]);
		});
	});

	describe('kept in memory', () => {
		it('asks nothing again for a proved block, nor after the next one', async (): Promise<void> => {
			const { chain, host } = underRules(150);
			const blocks = [HEIGHT, HEIGHT + 100];
			expect(await host.ask(...blocks)).to.deep.equal([
				'proved 151',
				'proved 51',
				`headers ${HEIGHT} 151`
			]);
			chain.extend(HEIGHT + 151);
			expect(await host.ask(...blocks)).to.deep.equal([
				'proved 152',
				'proved 52'
			]);
		});

		it('drops a block less than 144 deep under a tip that does not link, and no deeper one', async (): Promise<void> => {
			const top = HEIGHT + 144;
			for (const [what, change, moved] of [
				['a replaced tip', ({ chain }): void => chain.remine(top), 0],
				[
					'a tip rolled back',
					({ chain, server }): void => {
						server.accepted = headerAt(top - 1, chain.hexAt(top - 1));
					},
					-1
				],
				['two blocks at once', ({ chain }): void => chain.extend(top + 2), 2]
			] as [string, (w: ReturnType<typeof underRules>) => void, number][]) {
				const w = underRules(144);
				await w.host.ask(HEIGHT, HEIGHT + 1, top - 3);
				change(w);
				expect(await w.host.ask(HEIGHT), what).to.deep.equal([
					`proved ${145 + moved}${FAR}`
				]);
				expect(await w.host.ask(HEIGHT + 1, top - 3), what).to.deep.equal([
					`proved ${144 + moved}`,
					`proved ${4 + moved}`,
					`headers ${HEIGHT + 1} ${144 + moved}`
				]);
			}
		});

		it('proves a block no more once another took its place', async (): Promise<void> => {
			const { chain, host } = underRules(10);
			const old = host.at(HEIGHT + 5);
			expect((await host.ask(old))[0]).to.equal('proved 6');
			chain.remine(HEIGHT + 5);
			expect(await host.ask(old, HEIGHT + 5)).to.deep.equal([
				OTHER,
				'proved 6',
				`headers ${HEIGHT + 5} 6`
			]);
			// Not kept: it can come back.
			expect(await host.ask(old)).to.deep.equal([
				OTHER,
				`headers ${HEIGHT + 5} 6`
			]);
		});

		it('knows the block of a funding the engine has proved', async (): Promise<void> => {
			for (const [depth, answer, ...later] of [
				[3, 'proved 4', 'proved 4', list1(3)],
				[144, 'proved 145', `proved 145${FAR}`],
				[200, `proved 201${FAR}`, `proved 201${FAR}`]
			] as const) {
				const { chain, server, host } = underRules(depth);
				await host.backend.getAssetSpliceInclusion(TX, HEIGHT);
				server.requests.length = 0;
				expect(await host.ask(HEIGHT)).to.deep.equal([answer]);
				chain.remine(HEIGHT + depth);
				expect(await host.ask(HEIGHT)).to.deep.equal(later);
			}
		});

		it('takes no block over from the engine that was proved under another tip', async (): Promise<void> => {
			for (const [what, change, taken] of [
				['the same', (): void => undefined, true],
				['replaced', ({ chain }): void => chain.remine(HEIGHT + 3), false],
				['the next', ({ chain }): void => chain.extend(HEIGHT + 4), false],
				[
					'at another height',
					({ server }): void => {
						server.accepted = { height: HEIGHT + 4 };
					},
					false
				]
			] as [string, (w: ReturnType<typeof underRules>) => void, boolean][]) {
				const w = underRules(3);
				const tip = w.chain.tip();
				const { hash } = headerAt(HEIGHT, w.chain.hexAt(HEIGHT));
				change(w);
				w.host.backend['blockProofs'].learn(HEIGHT, hash, tip);
				const [, ...requests] = await w.host.ask(HEIGHT);
				expect(requests.length === 0, what).to.equal(taken);
			}
		});

		it('holds 2,048 blocks, and gives the place of one unasked for 10 minutes to another', async (): Promise<void> => {
			const { server, host } = underRules(2100);
			const heights = Array.from({ length: 2100 }, (_, i) => HEIGHT + i);
			const rounds = async (of: number[]): Promise<number> => {
				// In two calls, since one has at most 2,048 answers.
				for (const part of [of.slice(0, 1050), of.slice(1050)])
					for (const answer of await host.backend.proveBlocks(
						part.map((h) => host.at(h))
					))
						expect(inShort(answer)).to.match(/^proved/);
				return server.requests.splice(0).length;
			};
			expect(await rounds(heights)).to.be.above(0);
			expect(await rounds(heights)).to.equal(1);
			const left = heights.slice(100);
			clock.tick(600_000);
			expect(await rounds(left)).to.equal(1);
			clock.tick(1);
			expect(await rounds(left)).to.equal(1);
			expect(await rounds(left)).to.equal(0);
		});
	});

	describe('asked for many', () => {
		const every = (n: number, step: number, first: number): number[] =>
			Array.from({ length: n }, (_, i) => first + i * step);
		const FIRST = 1000;
		const TOP = FIRST + 300 * 48;
		let day: HeaderChain;
		/** 300 blocks too far apart for one list, each with the 144 after it, and no others. */
		const farApart = every(300, 432, FIRST);
		let far: IChainSource;
		before((): void => {
			day = new HeaderChain(FIRST);
			day.extend(TOP);
			const parts = farApart.map((height): HeaderChain => {
				const part = new HeaderChain(height);
				part.extend(height + 144);
				return part;
			});
			far = {
				hexAt: (height): string =>
					parts[Math.floor((height - FIRST) / 432)].hexAt(height),
				tip: (): IHeader => parts.at(-1)!.tip(),
				branch: (): unknown => null
			};
		});
		const over = (chain: IChainSource): Host => {
			const host = new Host(new FundingServer(chain));
			turnOnMainnetRules(named(host.backend));
			return host;
		};
		/** The requests out so far: how many, and how many headers they are for. */
		const cost = (requests: string[]): [number, number] => [
			requests.length,
			requests.reduce((sum, r) => sum + Number(r.split(' ')[2]), 0)
		];

		it('puts neighbours in one list, and has 8 lists on the way at once or 2,304 headers', async (): Promise<void> => {
			for (const [
				what,
				chain,
				heights,
				requests,
				headers,
				atOnce,
				fast,
				slow
			] of [
				['1 block', day, [FIRST], 1, 145, 1, 50, 1500],
				['10 of a day', day, every(10, 14, TOP - 126), 1, 127, 1, 50, 1500],
				['10 far apart', far, farApart.slice(0, 10), 10, 1450, 8, 100, 3000],
				['300 in a row', day, every(300, 1, TOP - 299), 1, 300, 1, 50, 1500],
				[
					'300 over 100 days',
					day,
					every(300, 48, FIRST),
					34,
					17602,
					5,
					350,
					10500
				],
				['300 far apart', far, farApart, 300, 43500, 8, 1900, 57000]
			] as [
				string,
				IChainSource,
				number[],
				number,
				number,
				number,
				number,
				number
			][])
				for (const [ms, took] of [
					[50, fast],
					[1500, slow]
				]) {
					const host = over(chain);
					host.server.answer = (_, honest): unknown => after(ms, honest);
					const questions = heights.map((h) => host.at(h));
					const [answers, time] = await timed(
						host.backend.proveBlocks([...questions].reverse())
					);
					expect(answers.map(inShort).reverse(), what).to.deep.equal(
						heights.map((h): string => {
							const depth = chain.tip().height - h;
							// A list shared with a neighbour reaches the tip from deeper down.
							const toTip = depth <= 144 || what === '300 in a row';
							return `proved ${depth + 1}${toTip ? '' : FAR}`;
						})
					);
					expect(
						[...cost(host.server.requests.splice(0)), time],
						`${what} at ${ms} ms`
					).to.deep.equal([requests, headers, took]);
					expect(host.server.atOnce, what).to.equal(atOnce);
					await host.backend.proveBlocks(questions);
					expect(host.server.requests, what + ' again').to.deep.equal([]);
				}
		});

		it('asks once for a block that is asked for twice, in one call or two', async (): Promise<void> => {
			const { host } = underRules(300);
			const other = HEIGHT + 100;
			const [first, second] = await Promise.all([
				host.ask(HEIGHT, HEIGHT, other),
				host.ask(other, HEIGHT)
			]);
			expect(first).to.deep.equal([
				`proved 301${FAR}`,
				`proved 301${FAR}`,
				`proved 201${FAR}`,
				`headers ${HEIGHT} 245`
			]);
			expect(second).to.deep.equal([`proved 201${FAR}`, `proved 301${FAR}`]);
			expect(await host.backend.proveBlocks([])).to.deep.equal([]);
		});

		it('reads the lower blocks of a later call in a list of their own, and ends both calls', async (): Promise<void> => {
			const host = over(day);
			const { server } = host;
			const held: (() => void)[] = [];
			server.answer = (_, honest): unknown =>
				new Promise((done) => held.push((): void => done(honest())));
			// The first call has blocks left that wait for a list.
			const first = host.ask(...every(10, 432, FIRST + 9 * 432));
			await idle();
			const second = host.ask(FIRST, FIRST + 100);
			await idle();
			server.answer = undefined;
			for (const release of held.splice(0)) release();
			for (const answers of [
				(await first).slice(0, 10),
				(await second).slice(0, 2)
			])
				for (const answer of answers) expect(answer).to.match(/^proved/);
		});

		it("leaves the engine's own funding its two requests in the same turn, and its place in the store", async (): Promise<void> => {
			const chain = new HeaderChain(FIRST);
			chain.extend(TOP);
			const later = 'cd'.repeat(32);
			chain.include(TX, TOP - 3);
			chain.include(later, TOP - 2);
			const host = over(chain);
			const { server, backend } = host;
			/** A lookup of the engine's: how it ends, after the requests of its first turn. */
			const lookUp = async (
				txid: string,
				height: number
			): Promise<string[]> => {
				const before = server.requests.length;
				const end = outcome(backend.getAssetSpliceInclusion(txid, height));
				const requests = server.requests.slice(before);
				return [...requests, await end];
			};
			const own = [`headers ${TOP - 3} 4`, `branch ${TOP - 3}`];
			const held: (() => void)[] = [];
			server.answer = (request, honest): unknown =>
				own.includes(request)
					? honest()
					: new Promise((done) => held.push((): void => done(honest())));
			const many = host.ask(...every(300, 48, FIRST));
			await idle();
			expect(await lookUp(TX, TOP - 3)).to.deep.equal([...own, 'proved 4']);
			expect(held.length, 'the host still waits for').to.equal(5);

			server.answer = undefined;
			for (const release of held.splice(0)) release();
			for (const answer of (await many).slice(0, 300))
				expect(answer).to.match(/^proved/);
			expect(await lookUp(later, TOP - 2)).to.deep.equal([
				`headers ${TOP - 2} 3`,
				`branch ${TOP - 2}`,
				'proved 3'
			]);
			expect(await lookUp(TX, TOP - 3)).to.deep.equal(['proved 4']);
			expect(await lookUp(later, TOP - 2)).to.deep.equal(['proved 3']);
		});

		it('ends after 8 lists over a server that answers nothing', async (): Promise<void> => {
			for (const [chain, heights, took] of [
				[far, farApart, 30_000],
				// Five long lists are out at first, and then three.
				[day, every(300, 48, FIRST), 60_000]
			] as [IChainSource, number[], number][]) {
				const host = over(chain);
				host.server.answer = (): unknown => new Promise(() => undefined);
				for (let n = 0; n < 2; n++) {
					const [answers, ms] = await timed(
						host.backend.proveBlocks(heights.map((h) => host.at(h)))
					);
					expect(answers.map(inShort)).to.deep.equal(
						heights.map(() => 'unavailable')
					);
					expect([host.server.requests.splice(0).length, ms]).to.deep.equal([
						8,
						took
					]);
				}
			}
		});

		it('goes on after a list that is refused among others that are not', async (): Promise<void> => {
			const host = over(far);
			const lost = farApart.filter((_, i) => i % 3 === 0);
			host.server.answer = (request, honest): unknown =>
				lost.some((h) => request === list1(144, h))
					? refusing('server busy - request timed out')
					: honest();
			const answers = (await host.ask(...farApart)).slice(0, 300);
			expect(
				farApart.filter((_, i) => answers[i] === 'unavailable')
			).to.deep.equal(lost);
		});

		it('ends for the blocks that still wait when the tip falls below them', async (): Promise<void> => {
			const host = over(far);
			const { server } = host;
			const held: (() => void)[] = [];
			server.answer = (_, honest): unknown =>
				new Promise((done) => held.push((): void => done(honest())));
			const asked = farApart.slice(0, 12);
			const asking = host.ask(...asked);
			await idle();
			// Eight lists are out. The tip falls to the last header of the tenth.
			const top = asked[9] + 144;
			server.accepted = headerAt(top, far.hexAt(top));
			server.answer = undefined;
			for (const release of held.splice(0)) release();
			expect(await asking).to.deep.equal([
				...asked.map((h, i) =>
					i < 10 ? `proved ${top - h + 1}${i < 9 ? FAR : ''}` : 'unavailable'
				),
				...asked.slice(0, 10).map((h) => list1(144, h))
			]);
		});

		it('gets further at each call with a server that hangs up after every 100 blocks', async (): Promise<void> => {
			const host = over(far);
			let answered = 0;
			host.server.answer = (_, honest): unknown =>
				++answered > 100 ? refusing('close connect') : honest();
			const proved: number[] = [];
			for (let n = 0; n < 3; n++) {
				answered = 0;
				const all = await host.ask(...farApart);
				const answers = all.splice(0, 300);
				proved.push(answers.filter((a) => a.startsWith('proved')).length);
				expect(
					answers.filter((a) => a === 'unavailable').length + proved[n]
				).to.equal(300);
				// No more than one round goes to a closed connection.
				expect(all.length).to.be.at.most(108);
			}
			expect(proved).to.deep.equal([100, 200, 300]);
		});

		it('has at most 2,048 blocks without an answer at once, however many it is asked for', async (): Promise<void> => {
			const { server, host } = underRules(2100);
			const heights = every(2100, 1, HEIGHT);
			const held: (() => void)[] = [];
			server.answer = (_, honest): unknown =>
				new Promise((done) => held.push((): void => done(honest())));
			const without = (answers: string[]): number =>
				answers.filter((a) => a === 'unavailable').length;
			const first = host.ask(...heights);
			await idle();
			const second = host.ask(...heights.slice(-100));
			server.answer = undefined;
			for (const release of held.splice(0)) release();
			expect(without(await first)).to.equal(52);
			// 48 of them are the first call's too.
			expect(without(await second)).to.equal(52);
			expect(without(await host.ask(...heights))).to.equal(0);
		});
	});

	describe('of the node', () => {
		const nodeOver = (chainBackend?: unknown): LightningNode => {
			const key = crypto.createHash('sha256').update('block proof').digest();
			const point = getPublicKey(key);
			return new LightningNode({
				nodePrivateKey: key,
				channelBasepoints: {
					fundingPubkey: point,
					revocationBasepoint: point,
					paymentBasepoint: point,
					delayedPaymentBasepoint: point,
					htlcBasepoint: point,
					firstPerCommitmentPoint: point
				},
				perCommitmentSeed: key,
				fundingPrivkey: key,
				network: Network.REGTEST,
				chainBackend
			} as ConstructorParameters<typeof LightningNode>[0]);
		};

		it('asks its chain backend', async (): Promise<void> => {
			const { server, host } = underRules(3);
			const node = nodeOver(host.backend);
			try {
				expect(node.canProveBlocks()).to.equal(true);
				expect(server.requests).to.deep.equal([]);
				expect(
					(await node.proveBlocks([host.at(HEIGHT)])).map(inShort)
				).to.deep.equal(['proved 4']);
			} finally {
				await node.destroy();
			}
		});

		it('says that it proves nothing without one, or over one that cannot', async (): Promise<void> => {
			const { host } = underRules(3);
			const without = {
				subscribeToHeaders: async (): Promise<void> => undefined
			};
			const regtest = new Host(host.server);
			for (const backend of [undefined, without, regtest.backend]) {
				const node = nodeOver(backend);
				try {
					expect(node.canProveBlocks()).to.equal(false);
					expect(
						(await node.proveBlocks([host.at(HEIGHT), host.at(HEIGHT)])).map(
							inShort
						)
					).to.deep.equal(['unavailable', 'unavailable']);
				} finally {
					await node.destroy();
				}
			}
			expect(host.server.requests).to.deep.equal([]);
		});

		it('is named among the surfaces', (): void => {
			expect(AUXILIARY_CHANNELS_API.surfaces).to.include('proveBlocks:v1');
		});
	});
});
