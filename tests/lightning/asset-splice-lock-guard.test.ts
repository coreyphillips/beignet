/**
 * What takes an adopted asset splice back (#2417). A server that is behind, or
 * one answer without the splice's funding, holds the channel for good no more:
 * the splice only waits. The guard is the conversion lock's
 * (asset-conversion-reorg-guard.test.ts): a second absence at a rising tip, or
 * the splice in another block, still takes it back.
 *
 * The chain watcher and the manager are the engine's; the server is a tip and
 * the block it lists the splice in.
 */
import { expect } from 'chai';
import { Transaction } from 'bitcoinjs-lib';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
	ChainWatcher,
	computeScriptHash
} from '../../src/lightning/chain/chain-watcher';
import { AssetSpliceConfirmationCoordinator } from '../../src/lightning/channel/asset-splice-confirmation';
import type { IAssetSpliceAnchor } from '../../src/lightning/channel/asset-splice-lock';
import {
	ChannelManager,
	type IChannelManagerConfig
} from '../../src/lightning/channel/channel-manager';
import { encodeSpliceLockedMessage } from '../../src/lightning/message/splice';
import { turnOnMainnetRules } from '../../src/lightning/storage/final-wallet-network';
import { setupAssetSpliceProofs } from './helpers/asset-splice-proof-release';
import { TwoExitBackend } from './helpers/conversion-two-exits';

/** The splice's block, and the tip at which it locks at 3 confirmations. */
const HEIGHT = 20,
	LOCKED = 22;
const LEFT_OUT =
	'Asset splice funding locked 144 or more blocks ago but the server does not list it';
const HELD = ['reconcile'];
const tick = async (): Promise<void> => {
	for (let i = 0; i < 10; i++)
		await new Promise<void>((resolve): void => {
			setImmediate(resolve);
		});
};

describe('What takes an adopted asset splice back (#2417)', function () {
	this.timeout(30000);
	let dir: string, f: ReturnType<typeof setupAssetSpliceProofs>;
	let manager: ChannelManager, watcher: ChainWatcher, backend: TwoExitBackend;
	let txid: string, outputIndex: number;
	let retractions: number, reports: string[];
	/** The host's refusal of either call, once set. */
	let refuses: Error | undefined;
	/** The server's tip, and where it lists the splice, if it does. */
	let tip: number, listed: { height: number; block: string } | undefined;
	/** Confirmations it gives in the place of those its tip makes. */
	let confirmations: number | undefined;
	const HERE = { height: HEIGHT, block: 'b0'.repeat(32) };
	const ELSEWHERE = { height: HEIGHT, block: 'b1'.repeat(32) };

	/** A wallet's start: its manager and its watcher, over the store it has. */
	const start = async (): Promise<void> => {
		const { store, party } = f.devices[0];
		manager = new ChannelManager({
			finalOpening: {
				storage: store,
				root: party.root,
				dualFunding: {
					verifySpliceFunding: async (): Promise<void> => {
						if (refuses) throw refuses;
					},
					confirmSpliceFunding: async (): Promise<void> => undefined,
					retractSpliceFunding: async (): Promise<void> => {
						retractions++;
						if (refuses) throw refuses;
					}
				}
			},
			verifyRemoteFundingInput: async (): Promise<string> => 'unspent',
			persistence: { persist: () => 'committed' }
		} as unknown as IChannelManagerConfig);
		manager.on('error', (): void => undefined);
		manager.restoreAssetSpliceWatches(f.id);
		const out = Transaction.fromHex(
			f.evidence(0).candidate.funding.fundingTxHex
		).outs[outputIndex];
		backend = new TwoExitBackend();
		backend.getScriptHashHistory = async (
			hash
		): Promise<{ txid: string; height: number }[]> =>
			listed && hash === computeScriptHash(out.script)
				? [{ txid, height: listed.height }]
				: [];
		backend.listUnspent = async (): Promise<
			{ txid: string; outputIndex: number; valueSat: number; height: number }[]
		> =>
			listed
				? [{ txid, outputIndex, valueSat: out.value, height: listed.height }]
				: [];
		backend.getAssetSpliceInclusion = async (
			_txid,
			height
		): Promise<IAssetSpliceAnchor> => ({
			txid,
			blockHash: listed!.block,
			confirmations: confirmations ?? tip - height + 1
		});
		watcher = new ChainWatcher({ backend, channelManager: manager });
		watcher.on('error', (error: Error): void => {
			reports.push(error.message);
		});
		// As the node does.
		watcher.on('funding:depth-lost', (id: Buffer, lost?: string): void =>
			manager.forgetFinalFundingConfirmation(id, lost)
		);
		await watcher.start();
		backend.newBlock(tip);
		await watcher.watchFinalFundingOutput(
			Buffer.from(f.id, 'hex'),
			txid,
			outputIndex,
			3,
			out.script,
			out.value,
			true
		);
		await tick();
	};
	beforeEach(async () => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asset-splice-lock-guard-'));
		f = setupAssetSpliceProofs(dir);
		f.fundOpening();
		f.retain(0);
		f.sign(0, f.context(0));
		({ fundingTxid: txid, outputIndex } = f.evidence(0).candidate);
		retractions = 0;
		reports = [];
		refuses = undefined;
		tip = LOCKED;
		listed = HERE;
		confirmations = undefined;
	});
	/** Our lock at 3 confirmations, then the peer's. */
	const adopt = async (): Promise<void> => {
		await start();
		await peerLock();
		expect(available(), 'adopted and at depth').to.equal(true);
		expect(rows()).to.deep.equal(['local', 'peer', 'adopt']);
	};
	afterEach(() => {
		watcher?.stop();
		for (const d of f.devices) d.store.close();
		fs.rmSync(dir, { recursive: true, force: true });
	});

	/** The peer's lock, which has the last sample proved again. */
	const peerLock = (): Promise<boolean> =>
		manager.receiveAssetSpliceLocked(
			f.devices[1].party.binding.nodeId,
			lockMessage()
		);
	const lockMessage = (): Buffer =>
		encodeSpliceLockedMessage({
			channelId: Buffer.from(f.id, 'hex'),
			fundingTxid: Buffer.from(txid, 'hex').reverse()
		});
	const available = (): boolean =>
		manager.isAssetSpliceFundingAvailable(f.id, txid);
	/** The lock's rows on disk. */
	const rows = (): string[] =>
		(
			f.devices[0].store.readAssetSpliceJournal(f.id) as {
				records: { kind: string; event?: { kind: string } }[];
			}
		).records
			.filter((r): boolean => r.kind === 'asset-splice-lock')
			.map((r): string => r.event!.kind);
	/** What the lock wrote after the adoption. */
	const after = (): string[] => rows().slice(3);
	/** The server's next words, and a check at its tip. */
	const says = async (
		at: number,
		where: typeof listed | 'nowhere' = HERE
	): Promise<void> => {
		tip = at;
		listed = where === 'nowhere' ? undefined : where;
		backend.newBlock(tip);
		await tick();
	};
	/** The wallet stops, and starts again with this as the server's first words. */
	const restart = async (
		at: number,
		where: typeof listed | 'nowhere'
	): Promise<void> => {
		watcher.stop();
		tip = at;
		listed = where === 'nowhere' ? undefined : where;
		await start();
	};
	/** The splice waited, wrote nothing, and goes on with the next good answer. */
	const goesOn = async (at: number): Promise<void> => {
		expect(after()).to.deep.equal([]);
		await says(at);
		expect(available(), 'listed again').to.equal(true);
		expect(after()).to.deep.equal([]);
		expect(retractions).to.equal(0);
	};
	const held = async (at: number): Promise<void> => {
		expect(after()).to.deep.equal(HELD);
		expect(retractions).to.equal(1);
		await says(at);
		expect(available(), 'held for good').to.equal(false);
	};

	describe('a server that is behind', () => {
		beforeEach(adopt);

		it('takes nothing back with the splice in the same block, below its depth', async () => {
			await says(LOCKED - 1);
			expect(available()).to.equal(false);
			await goesOn(LOCKED + 1);
		});

		it('takes nothing back without the splice, however often it is asked', async () => {
			for (const at of [LOCKED - 4, LOCKED - 3, LOCKED - 2, LOCKED - 1]) {
				await says(at, 'nowhere');
				expect(available()).to.equal(false);
			}
			await goesOn(LOCKED + 1);
		});

		it("takes nothing back with the splice in another block, nor when the peer's lock has that proved again", async () => {
			await says(LOCKED + 3);
			await says(LOCKED + 2, ELSEWHERE);
			await peerLock();
			expect(available()).to.equal(false);
			await goesOn(LOCKED + 4);
		});

		it('leaves the splice available while its answer is deep enough', async () => {
			await says(LOCKED + 3);
			await says(LOCKED);
			expect(available()).to.equal(true);
			await goesOn(LOCKED + 4);
		});

		it('takes nothing back after a start', async () => {
			for (const where of [HERE, ELSEWHERE, 'nowhere'] as const) {
				await restart(LOCKED - 1, where);
				expect(available()).to.equal(false);
			}
			await goesOn(LOCKED + 1);
		});
	});

	it('is not taken back by fewer confirmations on its own block at a new tip', async () => {
		await adopt();
		confirmations = 1;
		await says(LOCKED + 1);
		expect(available()).to.equal(false);
		confirmations = undefined;
		await goesOn(LOCKED + 2);
	});

	describe('an answer without the splice', () => {
		beforeEach(adopt);

		it('takes nothing back once', async () => {
			await says(LOCKED + 1, 'nowhere');
			expect(available()).to.equal(false);
			await goesOn(LOCKED + 2);
		});

		it('does not count at the tip that last found the splice, nor twice at one tip', async () => {
			for (const at of [LOCKED, LOCKED, LOCKED + 1, LOCKED + 1]) {
				await says(at, 'nowhere');
				expect(after(), String(at)).to.deep.equal([]);
			}
			await says(LOCKED + 2, 'nowhere');
			await held(LOCKED + 3);
		});

		it('is forgotten once the splice is found again', async () => {
			await says(LOCKED + 1, 'nowhere');
			await goesOn(LOCKED + 2);
			await says(LOCKED + 3, 'nowhere');
			expect(after()).to.deep.equal([]);
			await says(LOCKED + 4, 'nowhere');
			await held(LOCKED + 5);
		});

		it('is forgotten also when the host refuses to verify the splice found again', async () => {
			await says(LOCKED + 1, 'nowhere');
			refuses = new Error('The host is busy');
			await says(LOCKED + 2);
			refuses = undefined;
			await says(LOCKED + 3, 'nowhere');
			expect(reports).to.deep.equal(['The host is busy']);
			await goesOn(LOCKED + 4);
		});

		it("counts at the manager's blocks for a caller that gives no tip", async () => {
			watcher.stop();
			for (const at of [LOCKED + 1, LOCKED + 2]) {
				expect(after()).to.deep.equal([]);
				manager.handleNewBlock(at);
				await manager.observeAssetSpliceFunding(
					f.id,
					txid,
					undefined,
					(): never => {
						throw new Error('There is nothing to prove');
					},
					(): boolean => true
				);
			}
			expect(after()).to.deep.equal(HELD);
		});

		it("counts at the watcher's tip, whatever block the node was told of by hand", async () => {
			const observe = manager.observeAssetSpliceFunding.bind(manager);
			manager.observeAssetSpliceFunding = (...args): Promise<void> => {
				manager.handleNewBlock(LOCKED + 9);
				return observe(...args);
			};
			await says(LOCKED + 1, 'nowhere');
			expect(after()).to.deep.equal([]);
			await says(LOCKED + 2, 'nowhere');
			await held(LOCKED + 3);
		});

		it('is not forgotten for an answer of a server that is behind', async () => {
			await says(LOCKED + 2, 'nowhere');
			await says(LOCKED + 1, ELSEWHERE);
			confirmations = 1;
			await says(LOCKED + 3);
			confirmations = undefined;
			expect(after()).to.deep.equal([]);
			await says(LOCKED + 4, 'nowhere');
			await held(LOCKED + 5);
		});

		it('stands for an older view that lists the splice in its block, and the splice waits there too', async () => {
			await says(LOCKED + 3);
			await says(LOCKED + 4, 'nowhere');
			await says(LOCKED + 3);
			expect(available(), 'at the older view').to.equal(false);
			await says(LOCKED + 5, 'nowhere');
			await held(LOCKED + 6);
		});

		it('is forgotten once the splice is found again at its own tip', async () => {
			await says(LOCKED + 3);
			await says(LOCKED + 4, 'nowhere');
			await says(LOCKED + 3);
			await says(LOCKED + 4);
			expect(available()).to.equal(true);
			await says(LOCKED + 5, 'nowhere');
			await goesOn(LOCKED + 6);
		});

		it('counts from the highest tip that found the splice', async () => {
			await says(LOCKED + 3);
			await says(LOCKED);
			await says(LOCKED + 3, 'nowhere');
			await says(LOCKED + 4, 'nowhere');
			await goesOn(LOCKED + 5);
		});

		it('does not count below the highest tip seen', async () => {
			await says(LOCKED + 1, 'nowhere');
			confirmations = 1;
			await says(LOCKED + 5);
			confirmations = undefined;
			await says(LOCKED + 3, 'nowhere');
			await goesOn(LOCKED + 6);
		});

		it('takes the splice back at the second rising tip, also after a start', async () => {
			await restart(LOCKED, 'nowhere');
			await says(LOCKED + 1, 'nowhere');
			expect(after()).to.deep.equal([]);
			await says(LOCKED + 2, 'nowhere');
			await held(LOCKED + 3);
		});
	});

	it('does not count an answer without it at the tip that locked and adopted it', async () => {
		tip = LOCKED - 1;
		await start();
		await peerLock();
		await says(LOCKED);
		expect(rows()).to.deep.equal(['peer', 'local', 'adopt']);
		await says(LOCKED, 'nowhere');
		await says(LOCKED + 1, 'nowhere');
		expect(after()).to.deep.equal([]);
		await says(LOCKED + 2, 'nowhere');
		await held(LOCKED + 3);
	});

	describe('in a closed channel, with nothing left to prove', () => {
		let check: (at: number, height?: number) => Promise<void>;
		beforeEach(async () => {
			let closed = false;
			const done = async (): Promise<void> => undefined;
			const lock = new AssetSpliceConfirmationCoordinator(
				f.devices[0].store,
				{
					verifySpliceFunding: done,
					confirmSpliceFunding: done,
					retractSpliceFunding: done
				},
				(): void => undefined,
				(): void => undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				(): boolean => closed
			);
			lock.restore(f.id);
			check = (at, height): Promise<void> =>
				lock.observe(
					f.id,
					txid,
					height,
					async (): Promise<IAssetSpliceAnchor> => {
						expect(closed, 'a proof in a closed channel').to.equal(false);
						return {
							txid,
							blockHash: HERE.block,
							confirmations: at - HEIGHT + 1
						};
					},
					(): boolean => true,
					undefined,
					false,
					at
				);
			await check(LOCKED, HEIGHT);
			await lock.receive(f.devices[1].party.binding.nodeId, lockMessage());
			expect(rows()).to.deep.equal(['local', 'peer', 'adopt']);
			closed = true;
		});

		it('is not taken back by two answers without it that have one with it between them, at the tip of the first', async () => {
			await check(LOCKED + 1);
			await check(LOCKED + 1, HEIGHT);
			await check(LOCKED + 2);
			expect(after()).to.deep.equal([]);
			await check(LOCKED + 3);
			expect(after()).to.deep.equal(HELD);
		});

		it('is taken back by two that have only an older view with it between them', async () => {
			await check(LOCKED + 2);
			await check(LOCKED + 1, HEIGHT);
			expect(after()).to.deep.equal([]);
			await check(LOCKED + 3);
			expect(after()).to.deep.equal(HELD);
		});
	});

	for (const at of [LOCKED, LOCKED + 1])
		it(`is taken back at once by the splice in another block, at ${
			at === LOCKED ? 'the same tip' : 'the next tip'
		}`, async () => {
			await adopt();
			await says(at, ELSEWHERE);
			await held(at + 1);
		});

	it('is not guarded before its adoption: our lock follows it to another block at any tip', async () => {
		await start();
		await says(LOCKED + 3);
		await says(LOCKED + 2, ELSEWHERE);
		expect(rows()).to.deep.equal(['local', 'local']);
	});

	it('is not guarded once held: a host that refused to take it back is asked again at any tip', async () => {
		await adopt();
		refuses = new Error('The host is busy');
		await says(LOCKED + 1, ELSEWHERE);
		expect(retractions).to.equal(1);
		refuses = undefined;
		await says(LOCKED - 1);
		expect(retractions).to.equal(2);
		expect(after()).to.deep.equal(HELD);
	});

	it('is not reported as left out before its adoption, nor once held for good', async () => {
		turnOnMainnetRules(f.devices[0].store);
		await start();
		for (const at of [200, 201]) await says(at, 'nowhere');
		expect(rows()).to.deep.equal(['local']);
		await says(202);
		await peerLock();
		await says(203, ELSEWHERE);
		for (const at of [400, 401]) await says(at, 'nowhere');
		expect(rows()).to.deep.equal(['local', 'peer', 'adopt', ...HELD]);
		expect(reports).to.deep.equal([]);
	});

	describe('an answer without the splice, long after its lock', () => {
		beforeEach(adopt);

		/** Two in a row, the second `depth` blocks above the splice's own. */
		const twice = async (depth: number): Promise<void> => {
			await says(HEIGHT + depth - 2);
			await says(HEIGHT + depth - 1, 'nowhere');
			expect(after()).to.deep.equal([]);
			await says(HEIGHT + depth, 'nowhere');
		};

		it('takes the splice back on regtest at any depth', async () => {
			await twice(1000);
			await held(HEIGHT + 1001);
			expect(reports).to.deep.equal([]);
		});

		it('takes it back 143 blocks deep under the rules for real blocks, where a reorganisation can still go', async () => {
			turnOnMainnetRules(f.devices[0].store);
			await twice(143);
			await held(HEIGHT + 144);
			expect(reports).to.deep.equal([]);
		});

		for (const depth of [144, 5000])
			it(`is reported once and nothing more ${depth} blocks deep under those rules`, async () => {
				turnOnMainnetRules(f.devices[0].store);
				await twice(depth);
				await says(HEIGHT + depth + 1, 'nowhere');
				expect(reports).to.deep.equal([LEFT_OUT]);
				await goesOn(HEIGHT + depth + 2);
			});
	});
});
