/**
 * A server's error on one script's history (#2440) while an adopted asset
 * splice or conversion is missing from the server's coins, as after a spend:
 * no absence of it. An absence takes either of them back for good, and with
 * it the channel's payments and splices.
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
import { scratch } from './helpers/channel-type-pairs';
import {
	adoptBoth,
	depthOf,
	DIRECTION,
	lockKinds,
	lockRun,
	PAIRS,
	settleLong
} from './helpers/conversion-lock';
import {
	TwoExitBackend,
	watchCandidateOutput
} from './helpers/conversion-two-exits';
import {
	refusingHistories,
	type RefusingServer
} from './helpers/refusing-server';

describe("a server's error on the history of an adopted funding (#2440)", function () {
	this.timeout(180000);

	describe('an asset splice', () => {
		let dir: string, f: ReturnType<typeof setupAssetSpliceProofs>;
		let manager: ChannelManager, watcher: ChainWatcher;
		let backend: TwoExitBackend, server: RefusingServer;
		let txid: string, script: string, tip: number;
		/** What the host's check of the funding waits for. */
		let verifying: Promise<void> | undefined;
		let watch: () => Promise<void>;
		/** Whether the server lists the splice's coin. */
		let list: (listed: boolean) => void;

		beforeEach(async () => {
			dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asset-splice-history-'));
			f = setupAssetSpliceProofs(dir);
			f.fundOpening();
			f.retain(0);
			f.sign(0, f.context(0));
			const { store, party } = f.devices[0];
			const { outputIndex, funding } = f.evidence(0).candidate;
			txid = f.evidence(0).candidate.fundingTxid;
			verifying = undefined;
			manager = new ChannelManager({
				finalOpening: {
					storage: store,
					root: party.root,
					dualFunding: {
						verifySpliceFunding: async (): Promise<void> => verifying,
						confirmSpliceFunding: async (): Promise<void> => undefined,
						retractSpliceFunding: async (): Promise<void> => undefined
					}
				},
				verifyRemoteFundingInput: async (): Promise<string> => 'unspent',
				persistence: { persist: () => 'committed' }
			} as unknown as IChannelManagerConfig);
			manager.on('error', (): void => undefined);
			manager.restoreAssetSpliceWatches(f.id);
			const out = Transaction.fromHex(funding.fundingTxHex).outs[outputIndex];
			script = computeScriptHash(out.script);
			tip = 22;
			backend = new TwoExitBackend();
			backend.getAssetSpliceInclusion =
				async (): Promise<IAssetSpliceAnchor> => ({
					txid,
					blockHash: 'b0'.repeat(32),
					confirmations: tip - 20 + 1
				});
			const coin = { txid, outputIndex, valueSat: out.value, height: 20 };
			list = (listed): void =>
				void backend.coins.set(script, listed ? [coin] : []);
			list(true);
			backend.setHistory(script, [{ txid, height: 20 }]);
			server = refusingHistories(backend);
			watcher = new ChainWatcher({ backend, channelManager: manager });
			watcher.on('error', (): void => undefined);
			// As the node does.
			watcher.on('funding:depth-lost', (id: Buffer, lost?: string): void =>
				manager.forgetFinalFundingConfirmation(id, lost)
			);
			await watcher.start();
			await blocks(1);
			watch = (): Promise<void> =>
				watcher.watchFinalFundingOutput(
					Buffer.from(f.id, 'hex'),
					txid,
					outputIndex,
					3,
					out.script,
					out.value
				);
		});
		afterEach(() => {
			watcher?.stop();
			for (const d of f.devices) d.store.close();
			fs.rmSync(dir, { recursive: true, force: true });
		});
		const settle = async (): Promise<void> => {
			for (let i = 0; i < 10; i++)
				await new Promise<void>((done): void => {
					setImmediate(done);
				});
		};
		const blocks = async (count: number): Promise<void> => {
			for (let n = 0; n < count; n++) {
				backend.newBlock(++tip);
				await settle();
			}
		};
		/** Whether the splice counts as adopted, a block later. */
		const next = async (): Promise<boolean> => {
			await blocks(1);
			return manager.isAssetSpliceFundingAvailable(f.id, txid);
		};
		/** The lock's rows on disk. */
		const rows = (): string[] =>
			(
				f.devices[0].store.readAssetSpliceJournal(f.id) as {
					records: { kind: string; event?: { kind: string } }[];
				}
			).records
				.filter((r): boolean => r.kind === 'asset-splice-lock')
				.map((r): string => r.event!.kind);

		it('loses its depth in ten blocks of it once adopted, and writes nothing', async () => {
			await watch();
			await manager.receiveAssetSpliceLocked(
				f.devices[1].party.binding.nodeId,
				encodeSpliceLockedMessage({
					channelId: Buffer.from(f.id, 'hex'),
					fundingTxid: Buffer.from(txid, 'hex').reverse()
				})
			);
			expect(await next(), 'adopted').to.equal(true);
			expect(rows()).to.deep.equal(['local', 'peer', 'adopt']);
			list(false);
			server.refuse(script);
			for (let n = 0; n < 10; n++)
				expect(await next(), 'refused').to.equal(false);
			expect(rows()).to.deep.equal(['local', 'peer', 'adopt']);
			server.refused.clear();
			list(true);
			expect(await next(), 'answered').to.equal(true);
		});

		it("does not lock on the host's check of an earlier block", async () => {
			let verified!: () => void;
			verifying = new Promise<void>((done): void => {
				verified = done;
			});
			const watching = watch();
			await settle();
			list(false);
			server.refuse(script);
			await blocks(1);
			verified();
			await watching;
			await settle();
			expect(rows()).to.deep.equal([]);
			server.refused.clear();
			list(true);
			await blocks(1);
			expect(rows()).to.deep.equal(['local']);
		});
	});

	describe('an adopted conversion', () => {
		const s = scratch('conversion-history-');
		after(() => s.release());
		for (const kind of PAIRS)
			it(`loses its depth in ten blocks of it and writes nothing (${DIRECTION[kind]})`, async () => {
				const r = await lockRun(s, kind);
				await adoptBoth(r);
				const { G: i } = r;
				const manager = r.p.managers[i];
				const { watcher, backend } = await watchCandidateOutput(
					r,
					i,
					r.height,
					{ chain: r.chain, depth: r.depth }
				);
				watcher.on('funding:depth-lost', (id: Buffer, lost?: string): void =>
					manager.forgetFinalFundingConfirmation(id, lost)
				);
				const server = refusingHistories(backend);
				/** Whether the channel has its depth, at the next block. */
				const next = async (): Promise<boolean> => {
					r.chain.extend(r.chain.tipHeight + 1);
					backend.newBlock(r.chain.tipHeight);
					for (let n = 0; n < 3; n++) await settleLong(r.p);
					return depthOf(r, i);
				};
				expect(await next(), 'adopted').to.equal(true);
				const rows = lockKinds(r, i);
				const { coins } = backend;
				backend.coins = new Map();
				server.refuse(...coins.keys());
				for (let n = 0; n < 10; n++)
					expect(await next(), 'refused').to.equal(false);
				expect(lockKinds(r, i)).to.deep.equal(rows);
				expect(r.p.errors[i]).to.deep.equal([]);
				server.refused.clear();
				backend.coins = coins;
				expect(await next(), 'answered').to.equal(true);
				expect(lockKinds(r, i)).to.deep.equal(rows);
				watcher.stop();
			});
	});
});
