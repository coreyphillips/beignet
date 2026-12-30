/**
 * A server's error on one script's history (#2440). The request is answered,
 * the script is not, and that says nothing about the chain: no channel,
 * recorded close, spend or claim changes on it, no other script's reads wait
 * for it, and the watcher, or the node for a swap's contract, tells it once.
 * The managers of asset splices and conversions are in
 * history-read-errors-final.test.ts, the swaps in the tests of their engines.
 */
import { expect } from 'chai';
import crypto from 'crypto';
import { EventEmitter } from 'events';
import { Transaction } from 'bitcoinjs-lib';
import {
	ChainBackendUnavailableError,
	ChainWatcher,
	computeScriptHash
} from '../../src/lightning/chain/chain-watcher';
import { ElectrumBackend } from '../../src/lightning/chain/electrum-backend';
import type { IFinalOutputClaim } from '../../src/lightning/chain/final-output-claims';
import { LightningNode } from '../../src/lightning/node/lightning-node';
import { ok } from '../../src/utils';
import {
	refusingHistories,
	RefusingServer,
	TOO_LONG
} from './helpers/refusing-server';
import { FakeSwapChain } from './helpers/swap-harness';

const script = (n: number): Buffer =>
	Buffer.from('0020' + `0${n}`.repeat(32), 'hex');
const hash = (n: number): string => computeScriptHash(script(n));
const TIP = 1000;

const settle = async (): Promise<void> => {
	for (let n = 0; n < 20; n++)
		await new Promise<void>((done): void => {
			setImmediate(done);
		});
};

/** A transaction that spends `parent`'s output 0, or a coin of nobody's, and pays each script. */
const pays = (
	parent: Transaction | undefined,
	...to: number[]
): Transaction => {
	const tx = new Transaction();
	tx.version = 2;
	tx.addInput(parent ? parent.getHash() : crypto.randomBytes(32), 0);
	for (const n of to) tx.addOutput(script(n), 50_000 + n);
	return tx;
};

const outcome = (read: Promise<unknown>): Promise<unknown> =>
	read.catch((error: unknown): unknown => error);

type Coin = {
	txid: string;
	outputIndex: number;
	valueSat: number;
	height: number;
};

/** A script's coins on `chain`: what its history pays it and nothing there spends. */
const coinsOf = (
	chain: FakeSwapChain
): ((scriptHash: string) => Promise<Coin[]>) => {
	const history = chain.getScriptHashHistory.bind(chain);
	return async (scriptHash): Promise<Coin[]> => {
		const coins: Coin[] = [];
		const spent = new Set<string>();
		for (const { txid, height } of await history(scriptHash)) {
			const tx = Transaction.fromBuffer(await chain.getTransaction(txid));
			for (const { hash: from, index } of tx.ins)
				spent.add(Buffer.from(from).reverse().toString('hex') + index);
			tx.outs.forEach(({ script: to, value: valueSat }, outputIndex): void => {
				if (computeScriptHash(to) === scriptHash)
					coins.push({ txid, outputIndex, valueSat, height });
			});
		}
		return coins.filter((coin) => !spent.has(coin.txid + coin.outputIndex));
	};
};

describe("a server's error on one script's history (#2440)", function () {
	this.timeout(20000);

	describe('the backend', () => {
		const read = (entry: unknown): Promise<unknown> =>
			outcome(
				new ElectrumBackend({
					getAddressScriptHashesHistory: async () =>
						ok({ error: false, data: entry === undefined ? [] : [entry] })
				} as never).getScriptHashHistory(hash(1))
			);

		it('rejects with what the server says, in each of the shapes servers send', async () => {
			for (const [entry, reason] of [
				[{ error: TOO_LONG }, 'history too large'],
				[{ error: 'Too many history entries' }, 'Too many history entries'],
				[{ error: 'x'.repeat(5000) }, `: ${'x'.repeat(120)}`],
				[{ result: null }, 'no answer'],
				[undefined, 'no answer']
			] as const) {
				const error = (await read(entry)) as Error;
				expect(error, reason).to.be.instanceOf(ChainBackendUnavailableError);
				expect(error.message).to.include(reason);
				expect(error.message).to.include(hash(1).slice(0, 8));
				// It goes to a peer behind some words, in 256 bytes at most.
				expect(error.message.length).to.be.lessThan(180);
			}
		});

		it('gives a list as it is, also an empty one', async () => {
			expect(await read({ result: [] })).to.deep.equal([]);
			const result = [{ tx_hash: 'ab', height: 7 }, { tx_hash: 'cd' }];
			expect(await read({ result })).to.deep.equal([
				{ txid: 'ab', height: 7 },
				{ txid: 'cd', height: 0 }
			]);
		});
	});

	describe('the node', () => {
		it('tells of a refused swap contract, which the watcher does not read, at the third refusal and once a row', async () => {
			const server = new RefusingServer(async () => []);
			const node = Object.assign(Object.create(LightningNode.prototype), {
				_chainBackend: server.backend
			}) as LightningNode;
			const heard: string[] = [];
			node.on('node:error', ({ code, message }) => {
				heard.push(`${code}: ${message}`);
			});
			const read = (): Promise<unknown> =>
				outcome(node.swapChain().getScriptHashHistory(hash(1)));
			for (const row of [1, 2]) {
				server.refuse(hash(1));
				for (let n = 1; n <= 6; n++) {
					expect(await read()).to.be.instanceOf(ChainBackendUnavailableError);
					expect(heard).to.have.length(n < 3 ? row - 1 : row);
				}
				server.refused.clear();
				expect(await read()).to.deep.equal([]);
			}
			expect(heard[0]).to.match(/^CHAIN_WATCHER_ERROR: .*history too large$/);
			// The engine alone hears of a server that is gone, as before.
			server.backend.getScriptHashHistory = async (): Promise<never> => {
				throw new Error('The server is gone');
			};
			for (let n = 0; n < 4; n++)
				expect(await read()).to.have.property('message', 'The server is gone');
			expect(heard).to.have.length(2);
		});
	});

	describe('the chain watcher', () => {
		const channelId = Buffer.alloc(32, 7);
		let chain: FakeSwapChain, server: RefusingServer;
		let watcher: ChainWatcher, manager: EventEmitter;
		let claims: (parent: Transaction) => IFinalOutputClaim[];
		let said: string[], errors: string[];
		let newBlock: (height: number) => void;

		/** `tx` in the block at `height`, or in the mempool at 0. */
		const place = (tx: Transaction, height: number): Transaction => {
			chain.place(tx, height);
			return tx;
		};
		const blocks = async (count: number): Promise<void> => {
			for (let n = 0; n < count; n++) {
				newBlock(++chain.height);
				await settle();
			}
		};
		/** The timer that reads the watched outputs again each minute. */
		const minutes = async (count: number): Promise<void> => {
			for (let n = 0; n < count; n++) {
				watcher.recheckAllWatches();
				await settle();
			}
		};
		/** What was said since the last look. */
		const heard = (): string[] => said.splice(0);
		const watchFunding = (tx: Transaction): Promise<void> =>
			watcher.watchFundingOutput(channelId, tx.getId(), 0, 3, script(1));

		beforeEach(async () => {
			said = [];
			errors = [];
			claims = (): [] => [];
			chain = new FakeSwapChain();
			const listUnspent = coinsOf(chain);
			server = refusingHistories(chain);
			const say = (what: string) => (): boolean => !!said.push(what);
			manager = Object.assign(new EventEmitter(), {
				listChannels: (): [] => [],
				getChannel: (): undefined => undefined,
				handleNewBlock: (): void => undefined,
				handleFundingConfirmed: say('confirmed'),
				handleFundingSpent: (
					_id: Buffer,
					_tx: Transaction,
					height: number
				): void => void said.push(`closed at ${height}`),
				handleFundingSpendAbsent: say('close absent'),
				handleOutputSpent: (
					_txid: string,
					_index: number,
					_tx: Transaction,
					height: number
				): void => void said.push(`output spent at ${height}`),
				handleOutputUnspent: say('output unspent')
			});
			watcher = new ChainWatcher({
				backend: Object.assign(chain, {
					listUnspent,
					subscribeToHeaders: async (
						onNewBlock: (height: number) => void
					): Promise<void> => {
						newBlock = onNewBlock;
					},
					subscribeToScriptHash: async (): Promise<void> => undefined
				}),
				channelManager: manager as never,
				finalOutputClaims: (_id, parent): IFinalOutputClaim[] => claims(parent),
				missingDebounceMs: 0
			});
			for (const event of [
				'funding:missing',
				'funding:unseen',
				'funding:depth-lost'
			])
				watcher.on(event, say(event));
			watcher.on(
				'error',
				(error: Error): void => void errors.push(error.message)
			);
			await watcher.start();
			chain.height = TIP - 1;
			await blocks(1);
		});
		afterEach(() => watcher.stop());

		it("does not call an ordinary channel's funding missing in ten blocks of it, and finds it confirmed after them", async () => {
			const funding = place(pays(undefined, 1), 0);
			await watchFunding(funding);
			server.refuse(hash(1));
			await blocks(10);
			expect(heard()).to.deep.equal([]);
			place(funding, chain.height - 1);
			server.refused.clear();
			await blocks(1);
			expect(heard()[0]).to.equal('confirmed');
		});

		it('keeps a close it reported through ten blocks of it, and reports one that it hid', async () => {
			const funding = place(pays(undefined, 1), TIP - 5);
			await watchFunding(funding);
			await blocks(1);
			heard();
			server.refuse(hash(1));
			const close = place(pays(funding, 2), TIP + 1);
			await blocks(10);
			expect(heard(), 'hidden').to.deep.equal([]);
			server.refused.clear();
			await blocks(1);
			expect(heard()).to.deep.equal([`closed at ${TIP + 1}`]);
			server.refuse(hash(1));
			await blocks(10);
			expect(heard(), 'kept').to.deep.equal([]);
			// An answer without it still takes it back.
			server.refused.clear();
			chain.evict(close.getId());
			await blocks(1);
			expect(heard()).to.deep.equal(['close absent']);
		});

		it("keeps the spend of a force close's output through ten reads of it", async () => {
			const commitment = place(pays(undefined, 1), TIP - 5);
			const claim = place(pays(commitment, 2), TIP - 3);
			await watcher.watchOutput(commitment.getId(), 0, script(1));
			await minutes(1);
			expect(heard()).to.deep.equal([`output spent at ${TIP - 3}`]);
			server.refuse(hash(1));
			await minutes(10);
			expect(heard()).to.deep.equal([]);
			server.refused.clear();
			chain.evict(claim.getId());
			await minutes(1);
			expect(heard()).to.deep.equal(['output unspent']);
		});

		it('reads an output once more for a request that came during its read, and then leaves the server alone', async () => {
			const commitment = place(pays(undefined, 1), TIP - 5);
			await watcher.watchOutput(commitment.getId(), 0, script(1));
			await minutes(1);
			server.refuse(hash(1));
			server.asked.length = 0;
			await minutes(1);
			expect(server.asked).to.have.length(1);
			for (let n = 0; n < 3; n++) watcher.recheckAllWatches();
			await settle();
			expect(server.asked).to.have.length(3);
		});

		it('is told at the third refusal in a row and not again, until the server answers', async () => {
			await watchFunding(place(pays(undefined, 1), 0));
			await blocks(1);
			server.refuse(hash(1));
			await blocks(2);
			expect(errors).to.deep.equal([]);
			await blocks(10);
			expect(errors).to.have.length(1);
			expect(errors[0]).to.include('history too large');
			server.refused.clear();
			await blocks(1);
			server.refuse(hash(1));
			await blocks(2);
			expect(errors).to.have.length(1);
			await blocks(5);
			expect(errors).to.have.length(2);
		});

		it('leaves the watches of the other scripts to their own reads', async () => {
			await watchFunding(place(pays(undefined, 1), 0));
			const other = place(pays(undefined, 2), TIP - 5);
			server.refuse(hash(1));
			await watcher.watchFundingOutput(
				Buffer.alloc(32, 8),
				other.getId(),
				0,
				3,
				script(2)
			);
			await blocks(3);
			expect(heard()[0]).to.equal('confirmed');
			place(pays(other, 3), chain.height);
			await blocks(1);
			expect(heard()).to.deep.equal([`closed at ${chain.height - 1}`]);
		});

		describe("a splice's input", () => {
			let parent: Transaction, splice: Transaction, conflict: Transaction;
			beforeEach(() => {
				parent = place(pays(undefined, 1), TIP - 20);
				splice = pays(parent, 2);
				conflict = place(pays(parent, 3), TIP - 10);
			});

			it("is not called free of a conflict, nor the peer's claim of one refuted", async () => {
				const answers = (): Promise<unknown[]> =>
					Promise.all([
						outcome(
							watcher.readSpliceInputConflict(
								splice.toHex(),
								conflict.getId(),
								null,
								0
							)
						),
						outcome(
							watcher.verifySpliceInputConflict(
								splice.toHex(),
								conflict.getId(),
								1
							)
						)
					]);
				const [read, verified] = await answers();
				expect(read).to.include({ state: 'deep' });
				expect(verified).to.include({ inputIndex: 0, height: TIP - 10 });
				server.refuse(hash(1));
				for (const answer of await answers())
					expect(answer).to.be.instanceOf(ChainBackendUnavailableError);
			});

			it('is read again at the next block, and its conflict reported then', async () => {
				watcher.on(
					'splice:input-conflict',
					(_id, _splice, txid: string): void => void said.push(txid)
				);
				server.refuse(hash(1));
				watcher.watchSpliceInput(channelId, splice.getId(), {
					txid: parent.getId(),
					vout: 0,
					script: script(1),
					inputIndex: 0
				});
				await settle();
				expect(
					await watcher.readSpliceInputsNow(channelId, splice.getId())
				).to.deep.equal([]);
				await blocks(1);
				expect(heard()).to.deep.equal([]);
				server.refused.clear();
				await blocks(1);
				expect(heard()).to.deep.equal([conflict.getId()]);
			});

			it("lets a first read end only after the other inputs' answers", async () => {
				watcher.on(
					'splice:input-conflict',
					(_id, _splice, txid: string): void => void said.push(txid)
				);
				const other = place(pays(undefined, 4), TIP - 20);
				[parent, other].forEach((tx, inputIndex): void =>
					watcher.watchSpliceInput(channelId, splice.getId(), {
						txid: tx.getId(),
						vout: 0,
						script: script(inputIndex ? 4 : 1),
						inputIndex
					})
				);
				await settle();
				heard();
				server.refuse(hash(1));
				const taken = place(pays(other, 3), TIP - 10);
				const reads = await watcher.readSpliceInputsNow(
					channelId,
					splice.getId()
				);
				expect(heard()).to.deep.equal([taken.getId()]);
				expect(reads).to.have.length(1);
				expect(reads[0]).to.include({ inputIndex: 1, outcome: 'conflict' });
				const again = (): Promise<unknown> =>
					outcome(watcher.readSpliceInputsNow(channelId, splice.getId()));
				await again();
				expect(errors).to.deep.equal([]);
				await again();
				expect(errors).to.have.length(1);
				chain.getScriptHashHistory = async (): Promise<never> => {
					throw new Error('The server is gone');
				};
				expect(await again()).to.be.instanceOf(Error);
			});
		});

		describe('a final funding', () => {
			let funding: Transaction;
			const watchFinal = (): Promise<void> =>
				watcher.watchFinalFundingOutput(
					channelId,
					funding.getId(),
					0,
					3,
					script(1),
					funding.outs[0].value
				);
			beforeEach(() => {
				funding = place(pays(undefined, 1), TIP - 5);
				Object.assign(manager, {
					observeFinalFunding: (
						_id: string,
						_txid: string,
						height: number | undefined,
						parentAtDepth: boolean
					): void =>
						void said.push(
							`at ${height}${parentAtDepth ? ' with its parent' : ''}`
						)
				});
			});
			/** Makes it an asset opening's, whose anchor the watcher reports. */
			const opens = (): void =>
				void Object.assign(manager, {
					assetOpeningAnchor: (): object => ({ missingWitnesses: false }),
					observeAssetOpeningAnchor: (
						_id: string,
						_atDepth: boolean,
						_tx: undefined,
						height?: number
					): void => void said.push(`anchor at ${height}`)
				});

			it("keeps an asset opening's anchor in ten blocks of it, and finds a close in the block of a passing one", async () => {
				opens();
				await watchFinal();
				expect(heard()).to.include(`anchor at ${TIP - 5}`);
				server.refuse(hash(1));
				place(pays(funding, 2), TIP + 1);
				await blocks(1);
				expect(heard()).to.deep.equal(['funding:depth-lost', 'at undefined']);
				await blocks(9);
				expect(heard()).to.deep.equal(Array(9).fill('at undefined'));
				server.passing = true;
				await blocks(1);
				expect(heard()).to.deep.equal(['at undefined', `closed at ${TIP + 1}`]);
				await blocks(1);
				expect(heard()).to.include(`anchor at ${TIP - 5}`);
			});

			it('loses nothing to a refusal that a newer check has overtaken', async () => {
				opens();
				await watchFinal();
				const close = place(pays(funding, 2), 0);
				server.refuse(hash(1));
				let refuse!: () => void;
				const held = new Promise<void>((done): void => {
					refuse = done;
				});
				const { getScriptHashHistory } = chain;
				chain.getScriptHashHistory = async (
					scriptHash
				): ReturnType<typeof getScriptHashHistory> => {
					await held;
					return getScriptHashHistory(scriptHash);
				};
				await blocks(1);
				expect(heard()).to.include('funding:depth-lost');
				// The close leaves the mempool, and the coin is listed again.
				chain.evict(close.getId());
				await blocks(1);
				expect(heard()).to.include.members(['confirmed', `at ${TIP - 5}`]);
				refuse();
				await settle();
				expect(heard()).to.deep.equal([]);
			});

			it("keeps its own depth when its parent's history is refused, and loses it when the server is gone", async () => {
				const parent = place(pays(undefined, 4), TIP - 50);
				Object.assign(manager, {
					finalSpliceParent: (): object => ({
						fundingTxHex: parent.toHex(),
						fundingOutputIndex: 0
					})
				});
				await watchFinal();
				expect(heard()).to.include(`at ${TIP - 5} with its parent`);
				server.refuse(hash(4));
				await blocks(10);
				expect(heard()).to.deep.equal(Array(10).fill(`at ${TIP - 5}`));
				expect(errors).to.have.length(1);
				chain.getScriptHashHistory = async (): Promise<never> => {
					throw new Error('The server is gone');
				};
				await blocks(1);
				expect(heard()).to.include('funding:depth-lost');
			});

			it('claims every other output of its close, and hears the refused one once the server answers', async () => {
				const close = place(pays(funding, 2, 3), TIP - 1);
				const claim = pays(undefined, 5);
				claims = (parent): IFinalOutputClaim[] => {
					if (parent.getId() !== close.getId()) return [];
					const now = { relativeDelay: 0, absoluteHeight: 0 };
					return [
						{
							...now,
							outputIndex: 0,
							tx: null,
							ended: (): void => void said.push('ended')
						},
						{ ...now, outputIndex: 1, tx: claim }
					];
				};
				// The peer took the first output.
				place(pays(close, 6), TIP);
				server.refuse(hash(2));
				await watchFinal();
				await blocks(10);
				expect(chain.broadcasts).to.include(claim.toHex());
				expect(heard()).to.not.include('ended');
				server.refused.clear();
				await blocks(1);
				expect(heard()).to.include('ended');
			});

			for (const [what, height] of [
				['ends', TIP],
				['raises', 0]
			] as const)
				it(`${what} a claim whose own child's history is refused`, async () => {
					const close = place(pays(funding, 2), TIP - 1);
					const taken = place(pays(close, 6), height);
					const raise = pays(undefined, 5);
					// Its output is gone, so the child's history is read.
					place(pays(taken, 7), height);
					const now = { relativeDelay: 0, absoluteHeight: 0, tx: null };
					const ended = (tx: Transaction): void =>
						void said.push(`ended ${tx.getId() === taken.getId()}`);
					claims = (): IFinalOutputClaim[] => [
						{
							...now,
							outputIndex: 0,
							ended,
							raise: async (): Promise<Transaction> => raise,
							child: (): IFinalOutputClaim => ({
								...now,
								outputIndex: 0,
								ended
							})
						}
					];
					server.refuse(hash(6));
					await watchFinal();
					await blocks(10);
					if (height) expect(heard()).to.include('ended true');
					else expect(chain.broadcasts).to.include(raise.toHex());
					expect(server.asked).to.include(hash(6));
				});
		});
	});
});
