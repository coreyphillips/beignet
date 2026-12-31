/**
 * The two members of Electrum that the proof of a funding under the rules for
 * real blocks stands on: which server the wallet is connected to, and one
 * request to it as it is. Neither may dial. The client's own helpers connect
 * to a random public server when there is no client, so every connect of this
 * process is counted here, and answered only by a server on the loopback.
 */
import { expect } from 'chai';
import * as net from 'net';
import * as electrumClient from 'rn-electrum-client/helpers';
import sinon from 'sinon';
import * as tls from 'tls';
import {
	EAvailableNetworks,
	Electrum,
	EProtocol,
	TServer,
	Wallet
} from '../src';
import { ElectrumBackend } from '../src/lightning/chain/electrum-backend';
import { isUnansweredRead } from '../src/lightning/chain/unanswered-read';

type Request = { id: number; method: string; params: unknown[] };

/** As `Electrum` has them. */
interface IRawRequests {
	readonly connectedServer: string;
	requestFromServer(method: string, params: unknown[]): Promise<unknown>;
}
const raw = (electrum: Electrum): IRawRequests =>
	electrum as unknown as IRawRequests;

/** An Electrum server that answers what a connect asks, and `answers` to the rest. */
class Server {
	readonly requests: [string, unknown[]][] = [];
	answers: Record<string, object | ((params: unknown[]) => object)> = {};
	/** Connections that begin now are taken, and never answered. */
	silent = false;
	/** A request that gets no answer for now, while the others do. */
	owed = '';
	/** How often something was left without an answer. */
	unanswered = 0;
	/** How long an answer takes, in milliseconds. */
	delay = 0;
	private readonly sockets = new Set<net.Socket>();
	private readonly listener = net.createServer((socket): void => {
		this.sockets.add(socket);
		let rest = '';
		socket.on('error', (): void => undefined);
		socket.on('close', () => this.sockets.delete(socket));
		if (this.silent)
			return void socket.on('data', (): void => void this.unanswered++);
		socket.on('data', (chunk): void => {
			const lines = (rest + chunk).split('\n');
			rest = lines.pop()!;
			for (const line of lines) {
				const asked = JSON.parse(line) as Request | Request[];
				if (!Array.isArray(asked) && asked.method === this.owed) {
					this.unanswered++;
					continue;
				}
				const answer = Array.isArray(asked)
					? asked.map((r) => this.answer(r))
					: this.answer(asked);
				setTimeout(() => {
					if (!socket.destroyed) socket.write(JSON.stringify(answer) + '\n');
				}, this.delay);
			}
		});
	});

	async listen(at = 0): Promise<TServer> {
		await new Promise<void>((done) =>
			this.listener.listen(at, '127.0.0.1', done)
		);
		const { port } = this.listener.address() as net.AddressInfo;
		return { host: '127.0.0.1', ssl: 0, tcp: port, protocol: EProtocol.tcp };
	}

	private answer({ id, method, params }: Request): object {
		const known: Record<string, unknown> = {
			'server.version': ['test', '1.4'],
			'server.ping': null,
			'blockchain.scripthash.get_balance': { confirmed: 0, unconfirmed: 0 },
			'blockchain.headers.subscribe': { height: 1, hex: '00'.repeat(80) }
		};
		if (method in known) return { jsonrpc: '2.0', id, result: known[method] };
		this.requests.push([method, params]);
		const given = this.answers[method];
		const answer = typeof given === 'function' ? given(params) : given;
		return { jsonrpc: '2.0', id, ...answer };
	}

	get connections(): number {
		return this.sockets.size;
	}

	/** Tells every connection something that nobody asked for just now. */
	tell(method: string, ...params: unknown[]): void {
		for (const socket of this.sockets)
			socket.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
	}

	/** Every connection ends, as when a server goes down. */
	drop(): void {
		for (const socket of this.sockets) socket.destroy();
	}

	async close(): Promise<void> {
		this.drop();
		await new Promise((done) => this.listener.close(done));
	}
}

const key = (server: TServer): string => `127.0.0.1|tcp|${server.tcp}`;

/** What a promise was rejected with, as text. */
const refusal = (promise: Promise<unknown>): Promise<string> =>
	promise.then(
		(value): string => 'answered: ' + JSON.stringify(value),
		(error): string => (error instanceof Error ? error.message : String(error))
	);

describe('Electrum: one request to the connected server and to no other', function () {
	this.timeout(20000);
	const servers: Server[] = [];
	const wallets: Electrum[] = [];
	/** Every address this process connected to. */
	let dialled: string[];

	const newServer = async (): Promise<[Server, TServer]> => {
		const server = new Server();
		servers.push(server);
		return [server, await server.listen()];
	};
	const newElectrum = (
		server: TServer,
		network = EAvailableNetworks.regtest
	): Electrum => {
		const electrum = new Electrum({
			wallet: {
				sendMessage: (): void => undefined,
				isSwitchingNetworks: false,
				electrumOptions: { servers: { ...server } }
			} as unknown as Wallet,
			network,
			net,
			tls,
			servers: [server],
			pollConnection: false
		});
		// Nothing here is about the wallet's own subscriptions.
		(
			electrum as unknown as { restoreSubscriptionsBestEffort(): void }
		).restoreSubscriptionsBestEffort = (): void => undefined;
		wallets.push(electrum);
		return electrum;
	};
	const connected = async (server: TServer): Promise<Electrum> => {
		const electrum = newElectrum(server);
		const result = await electrum.connectToElectrum({});
		if (result.isErr()) throw result.error;
		return electrum;
	};

	beforeEach((): void => {
		dialled = [];
		const connect = net.Socket.prototype.connect;
		sinon.stub(net.Socket.prototype, 'connect').callsFake(function (
			this: net.Socket,
			...args: unknown[]
		): net.Socket {
			// connect(options), connect(port, host), or either in one list.
			const flat = args.flat() as unknown[];
			const options = flat[0] as { host?: string; port?: number };
			const [host, port] =
				typeof options === 'object'
					? [options.host, options.port]
					: [String(flat[1]), Number(flat[0])];
			dialled.push(`${host}:${port}`);
			if (host !== '127.0.0.1') return this;
			return (connect as (...a: unknown[]) => net.Socket).apply(this, args);
		});
	});
	afterEach(async (): Promise<void> => {
		for (const wallet of wallets.splice(0)) await wallet.disconnect();
		sinon.restore();
		for (const server of servers.splice(0)) await server.close();
	});

	it('sends the method as it is and hands on the result, also an empty one', async () => {
		const [server, at] = await newServer();
		const electrum = await connected(at);
		expect(raw(electrum).connectedServer).to.equal(key(at));
		for (const result of [
			{ count: 1, hex: 'ab', max: 2016 },
			['ab', 'cd'],
			'ab',
			// The client hands on the whole message for each of these.
			null,
			'',
			0
		]) {
			server.answers['blockchain.block.headers'] = { result };
			expect(
				await raw(electrum).requestFromServer(
					'blockchain.block.headers',
					[7, 1]
				)
			).to.deep.equal(result);
		}
		expect(server.requests).to.deep.equal(
			Array(6).fill(['blockchain.block.headers', [7, 1]])
		);
		expect(dialled).to.deep.equal([`127.0.0.1:${at.tcp}`]);
	});

	it('is rejected with what the server says, and when the server is gone', async () => {
		const [server, at] = await newServer();
		const electrum = await connected(at);
		server.answers['blockchain.block.headers'] = {
			error: { code: -32601, message: 'unknown method' }
		};
		const ask = (): Promise<string> =>
			refusal(raw(electrum).requestFromServer('blockchain.block.headers', [7]));
		expect(await ask()).to.equal('unknown method');
		server.drop();
		for (let n = 0; n < 2; n++) expect(await ask()).to.match(/^(?!answered)/);
		expect(server.requests).to.have.length(1);
		expect(dialled).to.deep.equal([`127.0.0.1:${at.tcp}`]);
	});

	it('names no server and sends nothing before a connect and after a disconnect', async () => {
		const [server, at] = await newServer();
		const electrum = newElectrum(at);
		const nothing = async (): Promise<void> => {
			expect(raw(electrum).connectedServer).to.equal('');
			expect(
				await refusal(raw(electrum).requestFromServer('blockchain.x', []))
			).to.equal('Electrum instance is disconnected.');
		};
		await nothing();
		expect(dialled).to.deep.equal([]);
		await electrum.connectToElectrum({});
		await electrum.disconnect();
		await nothing();
		expect(server.requests).to.deep.equal([]);
		expect(dialled).to.deep.equal([`127.0.0.1:${at.tcp}`]);
	});

	it('names the server the wallet moved to, and asks only that one', async () => {
		const [one, first] = await newServer();
		const [two, second] = await newServer();
		const electrum = await connected(first);
		await electrum.connectToElectrum({ servers: [second] });
		expect(raw(electrum).connectedServer).to.equal(key(second));
		two.answers['blockchain.x'] = { result: 'two' };
		expect(await raw(electrum).requestFromServer('blockchain.x', [])).to.equal(
			'two'
		);
		expect(one.requests).to.deep.equal([]);
	});

	it("hands on one script's error among the answers of a batch, and the chain backend rejects with it (#2440)", async () => {
		const [server, at] = await newServer();
		const electrum = await connected(at);
		const [used, refused, unused] = ['aa', 'bb', 'cc'].map((b) => b.repeat(32));
		const row = { tx_hash: 'dd'.repeat(32), height: 7 };
		const error = { code: 1, message: 'history too large' };
		server.answers['blockchain.scripthash.get_history'] = ([script]): object =>
			script === refused ? { error } : { result: script === used ? [row] : [] };
		const batch = await electrum.getAddressScriptHashesHistory([
			used,
			refused,
			unused
		]);
		if (batch.isErr()) throw batch.error;
		const entries = batch.value.data as { result?: object; error?: object }[];
		expect(entries.map((e) => e.error ?? e.result)).to.deep.equal([
			[row],
			error,
			[]
		]);
		const backend = new ElectrumBackend(electrum);
		expect(await backend.getScriptHashHistory(used)).to.deep.equal([
			{ txid: row.tx_hash, height: 7 }
		]);
		expect(await backend.getScriptHashHistory(unused)).to.deep.equal([]);
		expect(await refusal(backend.getScriptHashHistory(refused))).to.match(
			/^The server refused .*: history too large$/
		);
	});

	it('offers a transaction with its child at once, and tells a server that cannot from one that refuses them', async () => {
		const [server, at] = await newServer();
		const backend = new ElectrumBackend(await connected(at));
		const method = 'blockchain.transaction.broadcast_package';
		const said = (answer: object): Promise<string> => {
			server.answers[method] = answer;
			return refusal(backend.broadcastPackage(['aa', 'bb']));
		};
		const no = 'Failed to broadcast package: ';
		const low = 'mempool min fee not met, 100 < 240';
		for (const [result, expected] of [
			// The protocol's own form.
			[{ success: true }, 'answered: true'],
			[
				{ success: false, errors: [{ txid: 'aa'.repeat(32), error: low }] },
				no + low
			],
			[{ success: false }, no + 'no reason given'],
			// That of bitcoind, handed on.
			[
				{
					package_msg: 'success',
					'tx-results': { ['ab'.repeat(32)]: { txid: 'aa'.repeat(32) } }
				},
				'answered: true'
			],
			[
				{
					package_msg: 'transaction failed',
					'tx-results': {
						['ab'.repeat(32)]: { txid: 'aa'.repeat(32), error: low },
						['cd'.repeat(32)]: {
							txid: 'bb'.repeat(32),
							error: 'bad-txns-inputs-missingorspent'
						}
					}
				},
				no + low + '; bad-txns-inputs-missingorspent'
			],
			[{ package_msg: 'package-not-sorted' }, no + 'package-not-sorted'],
			[null, no + 'no reason given']
		] as const)
			expect(await said({ result })).to.equal(expected);
		for (const message of [
			// As electrs 0.10.10 says it, and others.
			'method not found',
			`unknown method "${method}"`,
			`Unsupported request: ${method}`
		])
			expect(
				await said({ error: { code: -32601, message } }),
				message
			).to.equal('answered: false');
		expect(await said({ error: { code: 1, message: 'busy' } })).to.equal(
			no + 'busy'
		);
		expect(server.requests[0]).to.deep.equal([method, [['aa', 'bb']]]);

		// No word on the two is told from a refusal of them.
		const unanswered = (): Promise<boolean> =>
			backend.broadcastPackage(['aa', 'bb']).then(
				(): boolean => false,
				(error): boolean => isUnansweredRead(error)
			);
		server.answers[method] = { result: { success: false } };
		expect(await unanswered()).to.equal(false);
		server.answers[method] = (): object => {
			server.drop();
			return {};
		};
		expect(await unanswered()).to.equal(true);
	});

	it("keeps out of another network's connection", async () => {
		const [server, at] = await newServer();
		await connected(at);
		const other = newElectrum(at, EAvailableNetworks.testnet);
		expect(raw(other).connectedServer).to.equal('');
		expect(
			await refusal(raw(other).requestFromServer('blockchain.x', []))
		).to.equal('Electrum instance is disconnected.');
		expect(server.requests).to.deep.equal([]);
		expect(dialled).to.have.length(1);
	});

	describe('a server that takes the connection and never answers', () => {
		/** Its dials end after `ms`, in place of half a minute. */
		const impatient = (electrum: Electrum, ms = 300): Electrum => {
			(electrum as unknown as { dialTimeoutMs: number }).dialTimeoutMs = ms;
			return electrum;
		};
		const answer = async (electrum: Electrum): Promise<string> => {
			const result = await electrum.connectToElectrum({});
			return result.isErr() ? result.error.message : result.value;
		};
		const NONE = 'The Electrum server did not answer.';
		const DONE = 'Connected to Electrum server.';
		const wait = (ms: number): Promise<void> =>
			new Promise((resolve) => setTimeout(resolve, ms));
		/** Until something said nothing gets an answer on `server`. */
		const asked = async (server: Server): Promise<void> => {
			while (!server.unanswered) await wait(5);
		};
		/** Until `server` has no connection left. */
		const gone = async (server: Server): Promise<void> => {
			for (let n = 0; n < 100 && server.connections; n++) await wait(5);
			expect(server.connections, 'open connections').to.equal(0);
		};
		/** Whether `electrum` has a server that answers it. */
		const served = async (electrum: Electrum): Promise<boolean> =>
			!!raw(electrum).connectedServer &&
			(await refusal(raw(electrum).requestFromServer('server.ping', []))) ===
				'answered: null';

		/** Subscribes as the wallet does, and notes what is heard. */
		const watches = (): {
			blocks(): Promise<{ error?: unknown; data?: unknown }>;
			script(): Promise<{ error?: unknown; data?: unknown }>;
			hears(server: Server): Promise<unknown[]>;
		} => {
			const network = 'bitcoinRegtest';
			const scriptHash = '11'.repeat(32);
			const heard: unknown[] = [];
			const onReceive = (data: unknown): void => void heard.push(data);
			return {
				blocks: () => electrumClient.subscribeHeader({ network, onReceive }),
				script: () =>
					electrumClient.subscribeAddress({ network, scriptHash, onReceive }),
				hears: async (server) => {
					server.tell('blockchain.headers.subscribe', { height: 2 });
					server.tell('blockchain.scripthash.subscribe', scriptHash, 'paid');
					await wait(50);
					return heard.splice(0);
				}
			};
		};
		const BOTH = [[{ height: 2 }], ['11'.repeat(32), 'paid']];

		it('is given up, and connects once it answers', async () => {
			const [server, at] = await newServer();
			server.silent = true;
			const electrum = impatient(newElectrum(at));
			// Whoever asks meanwhile gets the same dial, and the same end.
			expect(
				await Promise.all([answer(electrum), answer(electrum)])
			).to.deep.equal([NONE, NONE]);
			expect(dialled).to.have.length(1);
			expect(raw(electrum).connectedServer).to.equal('');
			await gone(server);
			// The closed client stays in its place: a request of the client's own
			// helpers fails there, and dials nobody.
			const { error } = await electrumClient.getAddressScriptHashBalance({
				scriptHash: '00'.repeat(32),
				network: 'bitcoinRegtest'
			});
			expect(error).to.equal(true);

			server.silent = false;
			expect(await answer(electrum)).to.equal(DONE);
			expect(raw(electrum).connectedServer).to.equal(key(at));
			// The dial that was given up takes nothing away later.
			await new Promise((resolve) => setTimeout(resolve, 700));
			server.answers['blockchain.x'] = { result: 'x' };
			expect(
				await raw(electrum).requestFromServer('blockchain.x', [])
			).to.equal('x');
			expect(dialled).to.deep.equal(Array(2).fill(`127.0.0.1:${at.tcp}`));
		});

		it('has answered a subscribe before it is given up, and the next connection hears of blocks and payments', async () => {
			const [server, at] = await newServer();
			server.answers['blockchain.scripthash.subscribe'] = { result: 'before' };
			server.owed = 'server.version';
			const electrum = impatient(newElectrum(at));
			const ends = answer(electrum);
			await asked(server);
			const { blocks, script, hears } = watches();
			expect((await blocks()).error).to.not.equal(true);
			expect((await script()).error).to.not.equal(true);
			expect(await hears(server)).to.deep.equal(BOTH);
			expect(await ends).to.equal(NONE);
			// Nothing is heard now, and a look at either says so.
			expect((await blocks()).error).to.equal(true);
			expect((await script()).error).to.equal(true);

			server.owed = '';
			expect(await answer(electrum)).to.equal(DONE);
			expect((await blocks()).data).to.not.equal('Already Subscribed.');
			expect((await script()).data).to.not.equal('Already Subscribed.');
			expect(await hears(server)).to.deep.equal(BOTH);

			// Connected anew where it is, it keeps both, and hears each once.
			expect(await answer(electrum)).to.equal(DONE);
			await blocks();
			await script();
			expect(await hears(server)).to.deep.equal(BOTH);
			expect(dialled).to.have.length(2);
		});

		it('or refuses it: what is asked for meanwhile is heard over the next connection', async () => {
			const [server, at] = await newServer();
			server.answers['blockchain.scripthash.subscribe'] = { result: 'before' };
			await server.close();
			const electrum = newElectrum(at);
			expect(await answer(electrum)).to.not.equal(DONE);
			const { blocks, script, hears } = watches();
			expect((await blocks()).error).to.equal(true);
			expect((await script()).error).to.equal(true);
			await server.listen(at.tcp);
			expect(await answer(electrum)).to.equal(DONE);
			await blocks();
			await script();
			expect(await hears(server)).to.deep.equal(BOTH);
		});

		it('gives way to the next server of the wallet', async () => {
			const [silent, first] = await newServer();
			const [, second] = await newServer();
			silent.silent = true;
			const electrum = impatient(newElectrum(first));
			electrum.servers = [first, second];
			expect(await answer(electrum)).to.equal(DONE);
			expect(raw(electrum).connectedServer).to.equal(key(second));
			expect(dialled).to.deep.equal([
				`127.0.0.1:${first.tcp}`,
				`127.0.0.1:${second.tcp}`
			]);
		});

		describe('with another wallet on the same network', () => {
			it('leaves the connection that the other has made meanwhile', async () => {
				const [silent, first] = await newServer();
				const [, second] = await newServer();
				const [, third] = await newServer();
				silent.silent = true;
				const electrum = impatient(newElectrum(first), 600);
				// Its next server would take the network's one client away.
				electrum.servers = [first, third];
				const waiting = answer(electrum);
				await asked(silent);
				const other = await connected(second);
				const { blocks } = watches();
				expect((await blocks()).data).to.be.an('object');
				expect(await waiting).to.equal(NONE);
				await gone(silent);
				// Asked for twice, each block of the other's would come twice.
				expect((await blocks()).data).to.equal('Already Subscribed.');
				expect(raw(other).connectedServer).to.equal(key(second));
				expect(await served(other)).to.equal(true);
				expect(dialled).to.not.include(`127.0.0.1:${third.tcp}`);
				// Half a second after its end, too.
				await wait(700);
				expect(await served(other)).to.equal(true);
				// What it has now is the other's.
				expect(await served(electrum)).to.equal(true);
			});

			it('leaves the dial that the other has under way', async () => {
				const [server, at] = await newServer();
				server.silent = true;
				const waiting = answer(impatient(newElectrum(at), 300));
				await asked(server);
				await wait(200);
				// The other begins just before that limit, and ends after it.
				server.silent = false;
				server.delay = 100;
				const other = newElectrum(at);
				expect(await answer(other)).to.equal(DONE);
				expect(await waiting).to.equal(NONE);
				expect(await served(other)).to.equal(true);
				expect(server.connections).to.equal(1);
			});

			it('leaves no connection open when both dial at once', async () => {
				const [server, at] = await newServer();
				server.silent = true;
				const both = [0, 0].map(() => impatient(newElectrum(at), 100));
				for (let n = 0; n < 3; n++) {
					// The first may ask over the second's connection, and fail at once.
					expect((await Promise.all(both.map(answer)))[1]).to.equal(NONE);
					await gone(server);
				}
				expect(dialled).to.have.length(6);
				server.silent = false;
				expect(await Promise.all(both.map(answer))).to.include(DONE);
				await wait(50);
				expect(server.connections).to.equal(1);
			});
		});

		describe('and a connect to another server meanwhile, as of a failover', () => {
			/** A wallet in a dial that nobody answers, its poll's word for a connect, and a second server. */
			const dialling = async (
				ms?: number
			): Promise<{
				electrum: Electrum;
				first: TServer;
				second: TServer;
				ends: Promise<string>;
				other: Server;
			}> => {
				const [silent, first] = await newServer();
				const [other, second] = await newServer();
				silent.silent = true;
				const electrum = impatient(newElectrum(first), ms);
				const ends = answer(electrum);
				await asked(silent);
				return { electrum, first, second, ends, other };
			};
			const to = async (
				electrum: Electrum,
				named?: TServer | TServer[]
			): Promise<string> => {
				const result = await electrum.connectToElectrum({ servers: named });
				return result.isErr() ? result.error.message : result.value;
			};
			const at = (...list: TServer[]): string[] =>
				list.map((server) => `127.0.0.1:${server.tcp}`);

			it('dials it after the one under way', async () => {
				const { electrum, first, second, ends } = await dialling();
				const moved = to(electrum, { ...second });
				expect(await ends).to.equal(NONE);
				expect(await moved).to.equal(DONE);
				expect(raw(electrum).connectedServer).to.equal(key(second));
				expect(dialled).to.deep.equal(at(first, second));
			});

			it('is not undone by the poll, or by the wallet, that ask for the server they have', async () => {
				const { electrum, first, second, ends, other } = await dialling();
				const moved = to(electrum, { ...second });
				await ends;
				// Its dial is under way, and the wallet has the first server still.
				other.delay = 50;
				while (dialled.length < 2) await wait(1);
				const { servers: own } = electrum;
				expect(own).to.deep.equal([first]);
				const configured = electrum.wallet.electrumOptions?.servers;
				expect(configured).to.deep.equal(first);
				expect(
					await Promise.all([
						to(electrum, own),
						to(electrum, configured),
						to(electrum),
						to(electrum, []),
						to(electrum, [{ ...second }]),
						moved
					])
				).to.deep.equal(Array(6).fill(DONE));
				expect(raw(electrum).connectedServer).to.equal(key(second));
				expect(dialled).to.deep.equal(at(first, second));
			});

			it('asks for the same server once', async () => {
				const { electrum, first, ends } = await dialling();
				expect(await to(electrum, { ...first })).to.equal(NONE);
				expect(await ends).to.equal(NONE);
				expect(dialled).to.deep.equal(at(first));
			});

			it('dials nobody for a wallet that was stopped meanwhile', async () => {
				const { electrum, first, second, ends } = await dialling(5000);
				const moved = to(electrum, second);
				await electrum.disconnect();
				await ends;
				expect(await moved).to.match(/disconnected/);
				expect(raw(electrum).connectedServer).to.equal('');
				expect(dialled).to.deep.equal(at(first));
			});
		});
	});
});
