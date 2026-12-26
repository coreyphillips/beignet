/**
 * An adopted asset splice through a chain check that proves it again
 * (#2304): what the last check proved stands until this one answers, so the
 * depth gate the listing reads and the parent an in-era splice reads do not
 * drop for the lookup. A failed lookup, another block, another height, a
 * spend or a lost depth still ends it.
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
import type { IAssetSpliceAnchor } from '../../src/lightning/channel/asset-splice-lock';
import {
	ChannelManager,
	type IChannelManagerConfig
} from '../../src/lightning/channel/channel-manager';
import { encodeSpliceLockedMessage } from '../../src/lightning/message/splice';
import { setupAssetSpliceProofs } from './helpers/asset-splice-proof-release';
import { TwoExitBackend } from './helpers/conversion-two-exits';

const BLOCK = 'b0'.repeat(32);
const tick = async (): Promise<void> => {
	for (let i = 0; i < 5; i++)
		await new Promise<void>((resolve): void => {
			setImmediate(resolve);
		});
};

describe('an adopted asset splice through a chain check (#2304)', function () {
	this.timeout(30000);
	let dir: string, f: ReturnType<typeof setupAssetSpliceProofs>;
	let manager: ChannelManager, txid: string, outputIndex: number;
	/** The host's refusal of a verify, once set. */
	let refuses: Error | undefined;
	beforeEach(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asset-splice-recheck-'));
		f = setupAssetSpliceProofs(dir);
		f.fundOpening();
		f.retain(0);
		f.sign(0, f.context(0));
		refuses = undefined;
		const { store, party } = f.devices[0];
		({ fundingTxid: txid, outputIndex } = f.evidence(0).candidate);
		manager = new ChannelManager({
			finalOpening: {
				storage: store,
				root: party.root,
				dualFunding: {
					verifySpliceFunding: async (): Promise<void> => {
						if (refuses) throw refuses;
					},
					confirmSpliceFunding: async (): Promise<void> => undefined,
					retractSpliceFunding: async (): Promise<void> => undefined
				}
			},
			verifyRemoteFundingInput: async (): Promise<string> => 'unspent',
			persistence: { persist: () => 'committed' }
		} as unknown as IChannelManagerConfig);
		manager.on('error', (): void => undefined);
		manager.restoreAssetSpliceWatches(f.id);
	});
	afterEach(() => {
		for (const d of f.devices) d.store.close();
		fs.rmSync(dir, { recursive: true, force: true });
	});

	/** What the listing's gate and an in-era splice's parent read. */
	const reads = (): { gate: boolean; available: boolean } => ({
		gate: (
			manager as unknown as {
				finalTransport: { hasDepth(id: string): boolean };
			}
		).finalTransport.hasDepth(f.id),
		available: manager.isAssetSpliceFundingAvailable(f.id, txid)
	});
	const open = { gate: true, available: true };
	const shut = { gate: false, available: false };
	const peerLock = (): Promise<boolean> =>
		manager.receiveAssetSpliceLocked(
			f.devices[1].party.binding.nodeId,
			encodeSpliceLockedMessage({
				channelId: Buffer.from(f.id, 'hex'),
				fundingTxid: Buffer.from(txid, 'hex').reverse()
			})
		);

	describe("the coordinator's observation", () => {
		/** The lookups of this case: each waits for `held`, then answers `answer`. */
		let held: Promise<void>, release: () => void;
		let answer: () => IAssetSpliceAnchor;
		const proof = (blockHash = BLOCK): IAssetSpliceAnchor => ({
			txid,
			blockHash,
			confirmations: 3
		});
		const hold = (): void => {
			held = new Promise<void>((resolve): void => {
				release = resolve;
			});
		};
		const check = (height = 20): Promise<string> =>
			manager
				.observeAssetSpliceFunding(
					f.id,
					txid,
					height,
					async (): Promise<IAssetSpliceAnchor> => {
						await held;
						return answer();
					},
					(): boolean => true
				)
				.then(
					(): string => 'resolved',
					(e: Error): string => e.message
				);
		/** Any report meanwhile, which evaluates the gate. */
		const report = (): void =>
			manager.observeFinalFunding(f.id, txid, 20, false);
		beforeEach(async () => {
			held = Promise.resolve();
			answer = proof;
			await check();
			manager.handleFundingConfirmed(Buffer.from(f.id, 'hex'), txid as never);
			report();
			await peerLock();
			expect(reads(), 'adopted and at depth').to.deep.equal(open);
			hold();
		});

		it('stays available while the lookup proves the same block again', async () => {
			const done = check();
			report();
			expect(reads(), 'inside the lookup').to.deep.equal(open);
			release();
			expect(await done).to.equal('resolved');
			report();
			expect(reads(), 'after it').to.deep.equal(open);
		});

		it("stays available while the peer's repeated splice_locked proves it again", async () => {
			const done = peerLock();
			await tick();
			report();
			expect(reads(), 'inside the lookup').to.deep.equal(open);
			release();
			expect(await done).to.equal(true);
			expect(reads(), 'after it').to.deep.equal(open);
		});

		it('ends at a failed lookup, until a later check proves it', async () => {
			answer = (): never => {
				throw new Error('Asset splice header unavailable');
			};
			const done = check();
			release();
			expect(await done).to.equal('Asset splice header unavailable');
			report();
			expect(reads()).to.deep.equal(shut);
			answer = proof;
			hold();
			const next = check();
			report();
			expect(reads(), 'the next lookup has no proof to keep').to.deep.equal(
				shut
			);
			release();
			await next;
			report();
			expect(reads()).to.deep.equal(open);
		});

		it('ends when the host refuses to verify the same block', async () => {
			refuses = new Error('Candidate funding has already been spent');
			const done = check();
			release();
			expect(await done).to.equal('Candidate funding has already been spent');
			report();
			expect(reads()).to.deep.equal(shut);
		});

		for (const what of ['lookup', "host's verify"])
			it(`closes the gate when the ${what} fails after the peer's splice_locked, with no report after it`, async () => {
				const reason = 'Asset splice check failed';
				if (what === 'lookup')
					answer = (): never => {
						throw new Error(reason);
					};
				else refuses = new Error(reason);
				const done = peerLock().then(
					(): string => 'resolved',
					(e: Error): string => e.message
				);
				await tick();
				report();
				expect(reads(), 'inside the lookup').to.deep.equal(open);
				release();
				expect(await done).to.equal(reason);
				expect(reads()).to.deep.equal(shut);
			});

		it('ends at a proof of another block', async () => {
			answer = (): IAssetSpliceAnchor => proof('b1'.repeat(32));
			const done = check();
			release();
			expect(await done).to.equal('resolved');
			report();
			expect(reads()).to.deep.equal(shut);
		});

		it('ends at once when the check is at another height', async () => {
			const done = check(21);
			report();
			expect(reads()).to.deep.equal(shut);
			release();
			await done;
		});

		it('ends at once when the watch is suspended inside the lookup', async () => {
			const done = check();
			manager.suspendAssetSpliceFunding(f.id, txid);
			report();
			expect(reads()).to.deep.equal(shut);
			release();
			await done;
			expect(reads(), 'the suspended check proves nothing').to.deep.equal(shut);
		});
	});

	describe("the chain watcher's check", () => {
		const other = '07'.repeat(32);
		let backend: TwoExitBackend, watcher: ChainWatcher;
		let height: number | undefined, tip: number;
		/** Each unspent read and lookup, held while its list is set. */
		let coinReads: (() => void)[] | undefined;
		let lookups: (() => void)[] | undefined;
		const turn = (list: (() => void)[] | undefined): Promise<void> =>
			list
				? new Promise<void>((resolve): void => {
						list.push(resolve);
				  })
				: Promise.resolve();
		const flush = async (list: (() => void)[]): Promise<void> => {
			for (const go of list.splice(0)) go();
			await tick();
		};
		/** Another watch's report, which evaluates the gate. */
		const report = (): void =>
			manager.observeFinalFunding(f.id, other, undefined, false);
		beforeEach(async () => {
			const out = Transaction.fromHex(
				f.evidence(0).candidate.funding.fundingTxHex
			).outs[outputIndex];
			height = 20;
			tip = 22;
			coinReads = lookups = undefined;
			backend = new TwoExitBackend();
			backend.setHistory(computeScriptHash(out.script), [{ txid, height: 20 }]);
			backend.listUnspent = async (): Promise<
				{
					txid: string;
					outputIndex: number;
					valueSat: number;
					height: number;
				}[]
			> => {
				await turn(coinReads);
				return height === undefined
					? []
					: [{ txid, outputIndex, valueSat: out.value, height }];
			};
			backend.getAssetSpliceInclusion =
				async (): Promise<IAssetSpliceAnchor> => {
					await turn(lookups);
					return { txid, blockHash: BLOCK, confirmations: tip - 20 + 1 };
				};
			watcher = new ChainWatcher({ backend, channelManager: manager });
			watcher.on('error', (): void => undefined);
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
				out.value
			);
			await tick();
			await peerLock();
			expect(reads(), 'adopted and at depth').to.deep.equal(open);
		});
		afterEach(() => watcher.stop());

		for (const trigger of ['a recheck with no new block', 'a new block'])
			it(`stays available from the start of ${trigger} to its end`, async () => {
				coinReads = [];
				lookups = [];
				if (trigger === 'a new block') backend.newBlock(++tip);
				else watcher.recheckAllWatches();
				await tick();
				expect(coinReads, 'the unspent read is held').to.have.length(1);
				report();
				expect(reads(), 'inside the unspent read').to.deep.equal(open);
				await flush(coinReads);
				expect(lookups, 'the lookup is held').to.have.length(1);
				report();
				expect(reads(), 'inside the lookup').to.deep.equal(open);
				await flush(lookups);
				report();
				expect(reads(), 'after the check').to.deep.equal(open);
			});

		it('stays available when a new block supersedes a check inside its lookup', async () => {
			lookups = [];
			watcher.recheckAllWatches();
			await tick();
			const first = lookups.splice(0);
			coinReads = [];
			backend.newBlock(++tip);
			await tick();
			await flush(first);
			report();
			expect(
				reads(),
				'the superseded check ended, the new one still reads the coins'
			).to.deep.equal(open);
			await flush(coinReads);
			await flush(lookups);
			report();
			expect(reads(), 'after the new check').to.deep.equal(open);
		});

		it('ends at once when the funding is spent or its read fails', async () => {
			// Each lookup is held, so what ends it is what the coins say.
			lookups = [];
			height = undefined;
			watcher.recheckAllWatches();
			await tick();
			expect(reads(), 'spent').to.deep.equal(shut);
			await flush(lookups);
			lookups = undefined;
			height = 20;
			watcher.recheckAllWatches();
			await tick();
			expect(reads(), 'back').to.deep.equal(open);
			backend.listUnspent = async (): Promise<never> => {
				throw new Error('The server did not answer');
			};
			watcher.recheckAllWatches();
			await tick();
			expect(reads(), 'unread').to.deep.equal(shut);
		});

		for (const [what, change] of [
			['the coins move it to another block', (): number => (height = 21)],
			['the tip is replaced', (): number => (tip = 21)]
		] as const)
			it(`ends at once when ${what}, below its depth`, async () => {
				lookups = [];
				change();
				if (tip === 21) backend.newBlock(tip);
				else watcher.recheckAllWatches();
				await tick();
				expect(lookups, 'the lookup is held').to.have.length(1);
				report();
				expect(reads()).to.deep.equal(shut);
			});

		it('ends when the watcher stops', async () => {
			coinReads = [];
			watcher.recheckAllWatches();
			await tick();
			watcher.stop();
			expect(reads()).to.deep.equal(shut);
		});
	});
});
