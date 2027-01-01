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
	IHeader,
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
	/** How many requests each message had. */
	readonly messages: number[] = [];
	/** What comes now gets no answer until goOn(). */
	silent = false;
	/** The same for this one request, while the others are answered. */
	owed = '';
	/** How often something was left without an answer. */
	unanswered = 0;
	/** What was asked over each connection. */
	private readonly sockets = new Map<net.Socket, Set<string>>();
	private waiting: (() => void)[] = [];
	private readonly listener = net.createServer((socket): void => {
		const methods = new Set<string>();
		this.sockets.set(socket, methods);
		let rest = '';
		socket.on('error', (): void => undefined);
		socket.on('close', () => this.sockets.delete(socket));
		socket.on('data', (chunk): void => {
			const lines = (rest + chunk).split('\n');
			rest = lines.pop()!;
			for (const line of lines) {
				const asked = JSON.parse(line) as Request | Request[];
				if (Array.isArray(asked)) this.messages.push(asked.length);
				const answers = (): void => {
					for (const { method } of [asked].flat()) methods.add(method);
					const answer = Array.isArray(asked)
						? asked.map((r) => this.answer(r))
						: this.answer(asked);
					if (!socket.destroyed) socket.write(JSON.stringify(answer) + '\n');
				};
				if (!this.silent && [asked].flat()[0].method !== this.owed) answers();
				else {
					this.unanswered++;
					this.waiting.push(answers);
				}
			}
		});
	});

	/** Answers again, and what has waited first. */
	goOn(): void {
		this.silent = false;
		this.owed = '';
		for (const answers of this.waiting.splice(0)) answers();
	}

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

	/** Tells of something over every connection that has subscribed to it. */
	tell(method: string, ...params: unknown[]): void {
		for (const [socket, asked] of this.sockets)
			if (asked.has(method))
				socket.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
	}

	/** Every connection ends, as when a server goes down. */
	drop(): void {
		for (const socket of this.sockets.keys()) socket.destroy();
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
	/** How long a connect takes, in milliseconds. */
	let far: number;
	/** The connections that were opened, and the most of them at once. */
	let opened: net.Socket[];
	let most: number;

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
		far = 0;
		opened = [];
		most = 0;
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
			const opens = (): net.Socket => {
				opened.push(this);
				// A server may hear of the end of one after the start of the next.
				most = Math.max(most, opened.filter((s) => !s.destroyed).length);
				return (connect as (...a: unknown[]) => net.Socket).apply(this, args);
			};
			if (!far) return opens();
			// Destroyed before that, it does not open any more.
			setTimeout(() => this.destroyed || opens(), far);
			return this;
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

	const get = 'blockchain.transaction.get';
	const ids = (count: number): string[] =>
		Array.from({ length: count }, (_, i) => i.toString(16).padStart(64, '0'));
	const missing = {
		error: { code: 2, message: 'No such mempool or blockchain transaction' }
	};

	it('asks for several transactions in one message, and tells one that the server does not have from no answer', async () => {
		const [server, at] = await newServer();
		const backend = new ElectrumBackend(await connected(at));
		const none = [
			// bitcoind with its index, as it is and as ElectrumX and Fulcrum hand it on.
			missing.error.message + '. Use gettransaction for wallet transactions.',
			"daemon error: DaemonError({'code': -5, 'message': 'No such mempool or blockchain transaction. Use gettransaction for wallet transactions.'})",
			// bitcoind without it, from electrs.
			'No such mempool transaction. Use -txindex or provide a block hash to enable blockchain transaction queries.',
			// The electrs that has an index of its own.
			'missing transaction'
		];
		const unknown = [
			'No such mempool transaction. Blockchain transactions are still in the process of being indexed.',
			"daemon error: DaemonError({'code': -5, 'message': 'No such mempool transaction. Use -txindex or provide a block hash'})",
			'batch response budget exhausted; not executed',
			'server busy - request timed out',
			''
		];
		const said: object[] = [
			...[...none, ...unknown].map((message) => ({
				error: { code: 1, message }
			})),
			// Some send no more than the text.
			{ error: 'missing transaction' },
			{ error: 'busy' },
			{ result: 'abcd' },
			{ result: null },
			{}
		];
		const asked = ids(said.length);
		server.answers[get] = ([txid]): object =>
			said[asked.indexOf(txid as string)];
		expect(await backend.findTransactions(asked)).to.deep.equal([
			...none.map(() => null),
			...unknown.map(() => undefined),
			null,
			undefined,
			Buffer.from('abcd', 'hex'),
			undefined,
			undefined
		]);
		expect(server.requests.slice(1)).to.deep.equal(
			asked.map((txid) => [get, [txid, false]])
		);
		expect(server.messages.slice(-1)).to.deep.equal([said.length]);
	});

	it('asks an ElectrumX, which counts misses, for a few at once and then for one in a while', async () => {
		const [server, at] = await newServer();
		const electrum = await connected(at);
		const backend = new ElectrumBackend(electrum);
		server.answers['server.features'] = {
			result: { server_version: 'ElectrumX 1.16.0' }
		};
		const has = new Set<unknown>();
		server.answers[get] = ([txid]): object =>
			has.has(txid) ? { result: 'ab' } : missing;
		const asked = async (count: number): Promise<number> =>
			(await backend.findTransactions(ids(count))).length;
		const start = Date.now();
		let passed = 0;
		sinon.stub(Date, 'now').callsFake(() => start + passed);
		expect(await asked(4)).to.equal(4);
		expect(await asked(20)).to.equal(6);
		const sent = server.messages.length;
		expect(await asked(20)).to.equal(0);
		expect(server.messages).to.have.length(sent);
		passed += 199_000;
		expect(await asked(20)).to.equal(0);
		passed += 1000;
		expect(await asked(20)).to.equal(1);
		passed += 600_000;
		expect(await asked(20)).to.equal(3);
		// One that it has is no miss.
		passed += 200_000;
		has.add(ids(1)[0]);
		for (let i = 0; i < 3; i++) expect(await asked(1)).to.equal(1);
		passed += 24 * 3600_000;
		expect(await asked(20)).to.equal(11 - 1);
		// A clock that is set back does not end it.
		passed -= 48 * 3600_000;
		expect(await asked(20)).to.be.at.most(1);
		passed += 2_000_000;
		expect(await asked(20)).to.be.at.least(9);
		expect(
			server.requests.filter(([method]) => method === 'server.features')
		).to.have.length(1);
	});

	it('asks a server once more what it is, where it was gone before it said so', async () => {
		const [server, at] = await newServer();
		const electrum = await connected(at);
		const backend = new ElectrumBackend(electrum);
		server.answers[get] = missing;
		server.answers['server.features'] = (): object => {
			server.drop();
			return {};
		};
		expect(await refusal(backend.findTransactions(ids(20)))).to.match(
			/^(?!answered)/
		);
		server.answers['server.features'] = {
			result: { server_version: 'ElectrumX 1.16.0' }
		};
		await electrum.disconnect();
		expect((await electrum.connectToElectrum({})).isOk()).to.equal(true);
		expect(await backend.findTransactions(ids(20))).to.have.length(10);
	});

	it('asks nothing of a server that is busy when it is asked what it is, and then as that says', async () => {
		const [server, at] = await newServer();
		const backend = new ElectrumBackend(await connected(at));
		server.answers[get] = missing;
		// All that an ElectrumX says in place of an answer.
		for (const [code, message] of [
			[-102, 'server busy - request timed out'],
			[-101, 'excessive resource usage'],
			[-32603, 'internal server error']
		]) {
			server.answers['server.features'] = { error: { code, message } };
			expect(await refusal(backend.findTransactions(ids(20)))).to.equal(
				message
			);
		}
		expect(server.messages.filter((count) => count > 4)).to.deep.equal([]);
		server.answers['server.features'] = {
			result: { server_version: 'ElectrumX 1.18.0' }
		};
		expect(await backend.findTransactions(ids(20))).to.have.length(10);
	});

	it('asks any other server for as many as it is given', async () => {
		for (const features of [
			{ result: { server_version: 'Fulcrum 1.9.1' } },
			{ result: { server_version: 'electrs/0.10.10' } },
			{ result: null },
			// Those that do not tell, each in its own words, and for good.
			{ error: { code: -32601, message: 'unknown method server.features' } },
			{ error: { code: -32601, message: 'Method server.features not found' } },
			{ error: { code: 1, message: 'discovery is disabled' } },
			{ error: 'unknown method server.features []' },
			{ error: 'discovery is disabled' }
		]) {
			const [server, at] = await newServer();
			const backend = new ElectrumBackend(await connected(at));
			server.answers['server.features'] = features;
			server.answers[get] = missing;
			for (let i = 0; i < 3; i++)
				expect(await backend.findTransactions(ids(20))).to.deep.equal(
					new Array(20).fill(null)
				);
		}
	});

	it('has no answer for any transaction without a connection, and connects nowhere', async () => {
		const [server, at] = await newServer();
		const electrum = await connected(at);
		const backend = new ElectrumBackend(electrum);
		server.answers['server.features'] = (): object => {
			server.drop();
			return {};
		};
		expect(await refusal(backend.findTransactions(ids(2)))).to.match(
			/^(?!answered)/
		);
		await electrum.disconnect();
		expect(await refusal(backend.findTransactions(ids(2)))).to.equal(
			'Electrum instance is disconnected.'
		);
		expect(server.requests).to.deep.equal([['server.features', []]]);
		expect(dialled).to.deep.equal([`127.0.0.1:${at.tcp}`]);
	});

	it('takes the height of a transaction from its depth, and its place in that block', async () => {
		const [server, at] = await newServer();
		const electrum = await connected(at);
		sinon
			.stub(electrum, 'getBlockHeader')
			.returns({ height: 100, hash: '', hex: '' });
		const backend = new ElectrumBackend(electrum);
		const [txid] = ids(1);
		let inBlock = 91;
		server.answers['blockchain.transaction.get_merkle'] = ([
			,
			height
		]): object =>
			height === inBlock
				? { result: { block_height: height, merkle: [], pos: 3 } }
				: { error: { code: 1, message: 'not in block' } };
		const height = async (
			result: object
		): Promise<number | null | undefined> => {
			server.answers[get] = { result };
			return backend.getTransactionHeight(txid);
		};
		expect(await height({ txid, confirmations: 10 })).to.equal(91);
		// The server has a block more than the wallet, or one fewer.
		inBlock = 92;
		expect(await height({ txid, confirmations: 10 })).to.equal(92);
		inBlock = 90;
		expect(await height({ txid, confirmations: 10 })).to.equal(90);
		// Neither its word nor its proof alone.
		inBlock = 50;
		expect(await height({ txid, confirmations: 10 })).to.equal(undefined);
		expect(await height({ txid: ids(2)[1], confirmations: 10 })).to.equal(
			undefined
		);
		expect(await height({ txid })).to.equal(0);
		server.answers[get] = missing;
		expect(await backend.getTransactionHeight(txid)).to.equal(null);
		server.answers[get] = { error: { code: 1, message: 'busy' } };
		expect(await refusal(backend.getTransactionHeight(txid))).to.equal('busy');
	});

	it('finds the block of a transaction on a server that gives none in the verbose form', async () => {
		const [server, at] = await newServer();
		const electrum = await connected(at);
		sinon
			.stub(electrum, 'getBlockHeader')
			.returns({ height: 5000, hash: '', hex: '' });
		const backend = new ElectrumBackend(electrum);
		const [txid] = ids(1);
		const merkle = 'blockchain.transaction.get_merkle';
		const said = (message: string): object => ({ error: { code: 1, message } });
		/** Its block, 0 where none has it, and what the server says of its bytes. */
		let inBlock = 5000 - 199;
		let bytes: object = { result: 'abcd' };
		server.answers[get] = ([, verbose]): object =>
			verbose ? said('verbose transactions are currently unsupported') : bytes;
		server.answers[merkle] = ([, height]): object => {
			if (!inBlock) return said('tx not found or is unconfirmed');
			return height === inBlock
				? { result: { block_height: height, merkle: [], pos: 0 } }
				: said('invalid confirmation height provided');
		};
		const asked = (): string[] =>
			server.requests.splice(0).map(([method, [id, value]]) => {
				expect(id ?? txid).to.equal(txid);
				return `${method.split('.').pop()} ${value}`;
			});
		expect(await backend.getTransactionHeight(txid)).to.equal(inBlock);
		const first = asked();
		// 200 blocks deep: the newest alone, and then eleven times 20 of them.
		expect(first.slice(0, 2)).to.deep.equal(['get true', 'get_merkle 5000']);
		expect(first).to.have.length(2 + 220);
		expect(first[2]).to.equal('get_merkle 5001');
		expect(await backend.getTransactionHeight(txid)).to.equal(inBlock);
		expect(asked()).to.deep.equal([`get_merkle ${inBlock}`]);

		// In the mempool, nowhere, or no answer.
		inBlock = 0;
		for (const [answer, height] of [
			[{ result: 'abcd' }, 0],
			[said('missing transaction'), null],
			[said('busy'), undefined]
		] as const) {
			bytes = answer;
			expect(await backend.getTransactionHeight(txid)).to.equal(height);
		}
		expect(asked()).to.include('get false').and.to.not.include('get true');

		// Nothing else that it says is a place.
		server.answers[merkle] = said('busy');
		expect(await refusal(backend.getTransactionHeight(txid))).to.equal('busy');
		server.answers[merkle] = { result: { merkle: [] } };
		expect(await refusal(backend.getTransactionHeight(txid))).to.match(
			/^No transaction position/
		);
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
		const at = (...list: TServer[]): string[] =>
			list.map((server) => `127.0.0.1:${server.tcp}`);
		const NONE = 'The Electrum server did not answer.';
		const DONE = 'Connected to Electrum server.';
		const wait = (ms: number): Promise<void> =>
			new Promise((resolve) => setTimeout(resolve, ms));
		/** Until something said nothing gets an answer on `server`. */
		const asked = async (server: Server): Promise<void> => {
			while (!server.unanswered) await wait(5);
		};
		/** Until `server` has no connection left, one that was only just made among them. */
		const gone = async (server: Server): Promise<void> => {
			await wait(50);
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
			const [server, only] = await newServer();
			server.silent = true;
			const electrum = impatient(newElectrum(only));
			// Whoever asks meanwhile gets the same dial, and the same end.
			expect(
				await Promise.all([answer(electrum), answer(electrum)])
			).to.deep.equal([NONE, NONE]);
			expect(dialled).to.have.length(1);
			expect(raw(electrum).connectedServer).to.equal('');
			await gone(server);
			// The closed client stays in its place: a request of the client's own
			// helpers fails there, and dials nobody.
			const { error, data } = await electrumClient.getAddressScriptHashBalance({
				scriptHash: '00'.repeat(32),
				network: 'bitcoinRegtest'
			});
			expect(error).to.equal(true);
			expect(String(data)).to.match(/Connection to server lost/);

			server.silent = false;
			expect(await answer(electrum)).to.equal(DONE);
			expect(raw(electrum).connectedServer).to.equal(key(only));
			// The dial that was given up takes nothing away later.
			await new Promise((resolve) => setTimeout(resolve, 700));
			server.answers['blockchain.x'] = { result: 'x' };
			expect(
				await raw(electrum).requestFromServer('blockchain.x', [])
			).to.equal('x');
			expect(dialled).to.deep.equal(at(only, only));
		});

		it('leaves no connection where it is given up, however far that had come', async () => {
			const [server, only] = await newServer();
			const electrum = impatient(newElectrum(only), 100);
			// Before it was open.
			far = 200;
			expect(await answer(electrum)).to.equal(NONE);
			await wait(300);
			expect(opened).to.have.length(0);
			// Made only when the server did not answer a ping over the one before.
			far = 0;
			expect(await answer(electrum)).to.equal(DONE);
			server.owed = 'server.ping';
			expect(await answer(impatient(electrum, 30_000))).to.not.be.oneOf([
				DONE,
				NONE
			]);
			await gone(server);
			expect(dialled).to.deep.equal(at(only, only, only));
			server.owed = '';
			expect(await answer(electrum)).to.equal(DONE);
			expect(server.connections).to.equal(1);
			await electrum.disconnect();
			// Open only after the wallet was stopped.
			far = 600;
			const ends = answer(electrum);
			await wait(50);
			await electrum.disconnect();
			await ends;
			await gone(server);
			expect(dialled).to.deep.equal(at(only, only, only, only, only));
		});

		it('keeps nobody from the next dial, also where one ends with an exception', async () => {
			const [, only] = await newServer();
			const electrum = newElectrum(only);
			const start = sinon
				.stub(require('rn-electrum-client/helpers'), 'start')
				.throws(new Error('no'));
			expect(await refusal(answer(electrum))).to.equal('no');
			start.restore();
			expect(await answer(electrum)).to.equal(DONE);
		});

		it('is an error and no exception, where there cannot be a connection', async () => {
			const none = { host: '127.0.0.1', tcp: 0, ssl: 1e6 };
			const electrum = newElectrum({ ...none, protocol: EProtocol.ssl });
			expect(await answer(electrum)).to.not.equal(DONE);
			expect(raw(electrum).connectedServer).to.equal('');
		});

		it('has answered a subscribe before it is given up, and the next connection hears of blocks and payments', async () => {
			const [server, only] = await newServer();
			server.answers['blockchain.scripthash.subscribe'] = { result: 'before' };
			server.owed = 'server.version';
			const electrum = impatient(newElectrum(only));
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
			const [server, only] = await newServer();
			server.answers['blockchain.scripthash.subscribe'] = { result: 'before' };
			await server.close();
			const electrum = newElectrum(only);
			expect(await answer(electrum)).to.not.equal(DONE);
			const { blocks, script, hears } = watches();
			expect((await blocks()).error).to.equal(true);
			expect((await script()).error).to.equal(true);
			await server.listen(only.tcp);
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
			expect(dialled).to.deep.equal(at(first, second));
		});

		describe('with another wallet on the same network', () => {
			/** A wallet that dials the first of `list`, which does not answer, and another one that asks for `own` meanwhile. */
			const dialling = async (
				list: TServer[],
				silent: Server,
				own: TServer,
				ms?: number
			): Promise<[Electrum, Electrum, Promise<string>, Promise<string>]> => {
				const [one, other] = [newElectrum(list[0]), newElectrum(own)];
				one.servers = list;
				const ends = answer(impatient(one, ms));
				await asked(silent);
				return [one, other, ends, answer(other)];
			};

			it('lets the other dial next, and leaves it the connection that this makes', async () => {
				const [silent, first] = await newServer();
				const [, second] = await newServer();
				const [, third] = await newServer();
				silent.silent = true;
				// Its own next server would take the network's one client away.
				const [one, other, ends, moved] = await dialling(
					[first, third],
					silent,
					second
				);
				expect(dialled).to.deep.equal(at(first));
				expect([await ends, await moved]).to.deep.equal([NONE, DONE]);
				expect(dialled).to.deep.equal(at(first, second));
				expect(raw(other).connectedServer).to.equal(key(second));
				// Half a second after its end, too.
				await wait(700);
				// What both have now is the other's.
				for (const wallet of [one, other])
					expect(await served(wallet)).to.equal(true);
			});

			it('hears of each block once, also where the server answers late', async () => {
				const [server, only] = await newServer();
				server.answers['blockchain.scripthash.subscribe'] = { result: 'now' };
				server.silent = true;
				const [, , ends, moved] = await dialling([only], server, only, 5000);
				const { blocks, script, hears } = watches();
				// Asked over the first one's connection, and answered with the rest.
				const both = [blocks(), script()];
				await wait(50);
				server.goOn();
				expect([await ends, await moved]).to.deep.equal([DONE, DONE]);
				await Promise.all(both);
				await blocks();
				await script();
				expect(await hears(server)).to.deep.equal(BOTH);
				expect(most).to.equal(1);
			});

			it('has one connection at a time where both dial at once, and none in the end', async () => {
				const [server, only] = await newServer();
				server.silent = true;
				const both = [0, 0].map(() => impatient(newElectrum(only), 100));
				for (let n = 0; n < 3; n++)
					expect(await Promise.all(both.map(answer))).to.deep.equal([
						NONE,
						NONE
					]);
				await gone(server);
				expect(dialled).to.have.length(6);
				server.silent = false;
				expect(await Promise.all(both.map(answer))).to.deep.equal([DONE, DONE]);
				expect(server.connections).to.equal(1);
				expect(most).to.equal(1);
			});

			it('dials nobody for one that is stopped while it waits', async () => {
				const [silent, first] = await newServer();
				const [, second] = await newServer();
				silent.silent = true;
				const [, other, ends, moved] = await dialling([first], silent, second);
				await other.disconnect();
				expect(await moved).to.match(/disconnected/);
				await ends;
				expect(dialled).to.deep.equal(at(first));
			});

			it('takes no connection from the other for one that is stopped while it waits', async () => {
				const [server, first] = await newServer();
				const [, second] = await newServer();
				const one = await connected(first);
				server.silent = true;
				// It asks its server whether that is there still.
				const ends = answer(one);
				await asked(server);
				const other = newElectrum(second);
				const moved = answer(other);
				// Its end closes the connection that both have, and this one makes another.
				await other.disconnect();
				server.goOn();
				expect(await ends).to.equal(DONE);
				expect(await moved).to.match(/disconnected/);
				expect(await served(one)).to.equal(true);
				expect(dialled).to.deep.equal(at(first, first));
			});
		});

		describe('with whole wallets, as an app opens them', () => {
			const HISTORY = 'blockchain.scripthash.get_history';
			const PHRASES = [
				'abandon '.repeat(11) + 'about',
				'zoo '.repeat(11) + 'wrong'
			];
			const whole: Wallet[] = [];

			beforeEach(() => {
				const any = Electrum.prototype as unknown as {
					dialServer(...args: unknown[]): Promise<unknown>;
				};
				const dial = any.dialServer;
				sinon.stub(any, 'dialServer').callsFake(function (
					this: Electrum,
					...args: unknown[]
				) {
					return dial.apply(impatient(this), args);
				});
			});
			afterEach(async () => {
				for (const wallet of whole.splice(0)) await wallet.stop();
			});

			/** A server that has nothing for anybody. */
			const empty = async (): Promise<[Server, TServer]> => {
				const [server, only] = await newServer();
				server.answers = {
					[HISTORY]: { result: [] },
					'blockchain.scripthash.listunspent': { result: [] },
					'blockchain.scripthash.subscribe': { result: null }
				};
				return [server, only];
			};
			const until = async (what: string, is: () => boolean): Promise<void> => {
				for (let n = 0; n < 1000 && !is(); n++) await wait(5);
				expect(is(), what).to.equal(true);
			};
			const opens = async (
				own: TServer
			): Promise<{
				wallet: Wallet;
				hash: string;
				blocks: number[];
				polls(): Promise<void>;
				reads(server: Server): number;
			}> => {
				const blocks: number[] = [];
				const made = await Wallet.create({
					mnemonic: PHRASES[whole.length],
					network: EAvailableNetworks.regtest,
					feeEstimationSource: 'electrum',
					electrumOptions: { net, tls, servers: own },
					onMessage: (what, data): void => {
						if (what === 'newBlock') blocks.push((data as IHeader).height);
					}
				});
				if (made.isErr()) throw made.error;
				const wallet = made.value;
				whole.push(wallet);
				// Before its first refresh has an answer, if it ever gets one.
				const address = await wallet.getAddress({ index: '0' });
				const hash = await wallet.getScriptHash({
					address,
					network: EAvailableNetworks.regtest
				});
				return {
					wallet,
					hash,
					blocks,
					polls: () =>
						(
							wallet.electrum as unknown as { checkConnection(): Promise<void> }
						).checkConnection(),
					reads: ({ requests }) =>
						requests.filter(([method, [h]]) => method === HISTORY && h === hash)
							.length
				};
			};

			it('one reads the chain as soon as it is connected, and waits for no block', async () => {
				const [server, only] = await empty();
				server.silent = true;
				const { wallet, polls, reads } = await opens(only);
				await until('the first refresh has ended', () => wallet.refreshFailed);
				server.silent = false;
				await polls();
				expect(wallet.electrum.connectedToElectrum).to.equal(true);
				await until('its history is read', () => reads(server) > 0);
				await until('a refresh has worked', () => !wallet.isRefreshing);
				expect(wallet.refreshFailed).to.equal(false);
			});

			it('one does not go on asking for what ends its connection', async () => {
				const [server, only] = await empty();
				server.answers[HISTORY] = (): object => {
					server.drop();
					return {};
				};
				const { wallet, polls } = await opens(only);
				await until('the first refresh has ended', () => wallet.refreshFailed);
				for (let n = 0; n < 6; n++) {
					await polls();
					await wait(50);
					await until('a refresh has ended', () => !wallet.isRefreshing);
				}
				expect(wallet.refreshFailed).to.equal(true);
				expect(wallet.electrum.connectedToElectrum).to.equal(true);
				expect(server.connections).to.equal(1);
				expect(
					dialled,
					'the first, its repeat, and then no more'
				).to.have.length(3);
			});

			it('one hears of blocks and payments over the connection that another has made', async () => {
				const [server, only] = await empty();
				server.silent = true;
				const one = await opens(only);
				await asked(server);
				const other = await opens(only);
				// The other's dial has begun, and is the one that is answered.
				await until('the next dial', () => server.unanswered > 1);
				server.goOn();
				await until(
					'the other is connected',
					() => other.wallet.electrum.connectedToElectrum
				);
				await until('the first has given up', () => one.wallet.refreshFailed);
				expect(one.wallet.electrum.connectedToElectrum).to.equal(false);
				const { length } = dialled;
				await one.polls();
				for (const { wallet, reads } of [one, other]) {
					expect(wallet.electrum.connectedToElectrum).to.equal(true);
					await until('its history is read', () => reads(server) > 0);
					await until('a refresh has ended', () => !wallet.isRefreshing);
				}
				expect(dialled, 'no connection of its own').to.have.length(length);

				server.tell('blockchain.headers.subscribe', {
					height: 2,
					hex: '00'.repeat(80)
				});
				await until(
					'both hear',
					() => !!(one.blocks.length && other.blocks.length)
				);
				await wait(50);
				expect([one.blocks, other.blocks]).to.deep.equal([[2], [2]]);
				for (const { hash, reads } of [one, other]) {
					const before = reads(server);
					server.tell('blockchain.scripthash.subscribe', hash, 'paid');
					await until('its payment is read', () => reads(server) > before);
				}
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
				other.silent = true;
				const moved = to(electrum, { ...second });
				await ends;
				// Its dial is under way, and the wallet has the first server still.
				await asked(other);
				const { servers: own } = electrum;
				expect(own).to.deep.equal([first]);
				const configured = electrum.wallet.electrumOptions?.servers;
				expect(configured).to.deep.equal(first);
				const all = [
					to(electrum, own),
					to(electrum, configured),
					to(electrum),
					to(electrum, []),
					to(electrum, [{ ...second }]),
					moved
				];
				other.goOn();
				expect(await Promise.all(all)).to.deep.equal(Array(6).fill(DONE));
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
