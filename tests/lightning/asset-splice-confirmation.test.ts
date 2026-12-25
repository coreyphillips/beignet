import { expect } from 'chai';
import { Transaction } from 'bitcoinjs-lib';
import {
	ChannelManager,
	type IChannelManagerConfig
} from '../../src/lightning/channel/channel-manager';
import { ChannelState } from '../../src/lightning/channel/types';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
	ChainWatcher,
	computeScriptHash
} from '../../src/lightning/chain/chain-watcher';
import type { IAuxiliaryDualFunding } from '../../src/lightning/channel/asset-opening-provider';
import { AssetSpliceConfirmationCoordinator } from '../../src/lightning/channel/asset-splice-confirmation';
import type { IAssetSpliceAnchor } from '../../src/lightning/channel/asset-splice-lock';
import { nodeStorageView } from '../../src/cli/node-storage-view';
import { Network } from '../../src/lightning/invoice/types';
import { encodeSpliceLockedMessage } from '../../src/lightning/message/splice';
import { LightningNode } from '../../src/lightning/node/lightning-node';
import type { IFundingProvider } from '../../src/lightning/node/types';
import { bindFinalDaemonView } from '../../src/lightning/storage/final-daemon-admission';
import {
	loadAssetSpliceExitProofs,
	recordAssetSpliceFundingPhase
} from '../../src/lightning/storage/asset-splice-exit-proofs';
import { SqliteStorage } from '../../src/lightning/storage/sqlite-storage';
import { setupAssetSpliceProofs } from './helpers/asset-splice-proof-release';
import { TestChain, TestChainBackend } from './helpers/auxiliary-chain';
import { referenceProvider } from './helpers/auxiliary-pair';
import { TwoExitBackend } from './helpers/conversion-two-exits';
import { boundParticipant } from './helpers/final-opening-signing';

describe('Splice lock, confirmed wallet receipt and offline recovery', function () {
	this.timeout(30000);
	let dir: string, f: ReturnType<typeof setupAssetSpliceProofs>;
	beforeEach(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asset-splice-confirmation-'));
		f = setupAssetSpliceProofs(dir);
		f.fundOpening();
	});
	afterEach(() => {
		for (const d of f.devices) d.store.close();
		fs.rmSync(dir, { recursive: true, force: true });
	});
	it('restores each publishable funding watch and requires fresh inclusion, both locks and confirmed wallet receipts before reporting adoption', async () => {
		const d = f.devices[0],
			peer = f.devices[1].party.binding.nodeId,
			id = f.id;
		const e = f.evidence(0);
		f.retain(0);
		recordAssetSpliceFundingPhase(
			d.store,
			loadAssetSpliceExitProofs(d.store, id, e.finalDigest)!
		);
		const sent: Buffer[] = [],
			watched: string[] = [],
			calls: string[] = [];
		let confirmWorks = false;
		const make = () =>
			new AssetSpliceConfirmationCoordinator(
				d.store,
				{
					verifySpliceFunding: async (ctx) => {
						calls.push('verify');
						expect(ctx.currentLock()!.fundingTxid).to.equal(
							e.candidate.fundingTxid
						);
					},
					confirmSpliceFunding: async (ctx) => {
						calls.push('confirm');
						expect(ctx.currentLock()!.adopted).to.equal(true);
						if (!confirmWorks) throw Error('wallet temporarily unavailable');
					},
					retractSpliceFunding: async (ctx) => {
						calls.push('retract');
						expect(ctx.currentLock()!.needsReconciliation).to.equal(true);
					}
				},
				(_id, ref, depth) => {
					watched.push(ref.fundingTxHex);
					expect(depth).to.equal(3);
				},
				(_peer, raw) => sent.push(raw)
			);
		let c = make();
		c.restore(id);
		expect(watched).to.deep.equal([e.candidate.funding.fundingTxHex]);
		const wire = encodeSpliceLockedMessage({
			channelId: Buffer.from(id, 'hex'),
			fundingTxid: Buffer.from(e.candidate.fundingTxid, 'hex').reverse()
		});
		expect(await c.receive('02' + '01'.repeat(32), wire)).to.equal(false);
		expect(await c.receive(peer, wire)).to.equal(true);
		expect(sent).to.be.empty;
		d.store.close();
		d.store = SqliteStorage.openFinalWallet(d.file, d.party.binding);
		c = make();
		c.restore(id);
		expect(c.status(id, e.candidate.fundingTxid)!.available).to.equal(false);
		const prove = async () => ({
			txid: e.candidate.fundingTxid,
			blockHash: 'ba'.repeat(32),
			confirmations: 3
		});
		await c
			.observe(id, e.candidate.fundingTxid, 4, prove, () => true)
			.catch(() => {});
		expect(c.status(id, e.candidate.fundingTxid)!.available).to.equal(false);
		expect(() => d.store.loadAdoptedAssetSpliceReceipt(id)).to.throw(
			/wallet proof/
		);
		confirmWorks = true;
		await c.observe(id, e.candidate.fundingTxid, 4, prove, () => true);
		expect(c.status(id, e.candidate.fundingTxid)!.available).to.equal(true);
		expect(sent.some((raw) => raw.equals(wire))).to.equal(true);
		expect(d.store.loadAdoptedAssetSpliceReceipt(id)?.finalDigest).to.equal(
			e.finalDigest
		);
		const inPoint = e.candidate.fundingTxid + ':' + e.candidate.outputIndex;
		d.store.reserveAssetSpliceWalletInputs(id, '19'.repeat(32), inPoint, []);
		expect(() =>
			d.store.reserveAssetSpliceWalletInputs(
				id,
				'20'.repeat(32),
				e.parent.fundingTxid + ':' + e.parent.outputIndex,
				[]
			)
		).to.throw(/active funding/);
		const successful = calls.filter((v) => v === 'confirm').length;
		await c.observe(id, e.candidate.fundingTxid, 4, prove, () => true);
		expect(calls.filter((v) => v === 'confirm')).to.have.length(successful);
		await c.observe(id, e.candidate.fundingTxid, undefined, prove, () => true);
		expect(c.status(id, e.candidate.fundingTxid)!.available).to.equal(false);
		expect(calls.at(-1)).to.equal('retract');
		expect(() => d.store.loadAdoptedAssetSpliceReceipt(id)).to.throw(
			/reconciliation/
		);
	});
	it('tracks both possible commitments, rejects conflicting lock winners, and ignores a stale inclusion lookup', async () => {
		const store = f.devices[0].store,
			id = f.id,
			peer = f.devices[1].party.binding.nodeId;
		const first = f.evidence(0),
			second = { ...f.otherCandidate(0), finalDigest: 'ca'.repeat(32) };
		for (const e of [first, second]) {
			f.retain(0, e);
			recordAssetSpliceFundingPhase(
				store,
				loadAssetSpliceExitProofs(store, id, e.finalDigest)
			);
		}
		let expiredVerification: (() => void) | undefined;
		const c = new AssetSpliceConfirmationCoordinator(
			store,
			{
				verifySpliceFunding: async () => expiredVerification?.(),
				confirmSpliceFunding: async () => {},
				retractSpliceFunding: async () => {}
			},
			() => {},
			() => {}
		);
		c.restore(id);
		const parent = first.parent.fundingTxid + ':' + first.parent.outputIndex;
		expect(c.fundingSpend(id, first.candidate.fundingTxid, [parent])).to.equal(
			'splice'
		);
		expect(c.fundingSpend(id, second.candidate.fundingTxid, [parent])).to.equal(
			'splice'
		);
		expect(c.fundingSpend(id, '01'.repeat(32), [parent])).to.equal('close');
		expect(
			c.fundingSpend(id, '01'.repeat(32), [
				first.candidate.fundingTxid + ':' + first.candidate.outputIndex
			])
		).to.equal('close');
		expect(
			c.fundingSpend(id, '01'.repeat(32), ['19'.repeat(32) + ':0'])
		).to.equal(undefined);
		const wire = (txid: string) =>
			encodeSpliceLockedMessage({
				channelId: Buffer.from(id, 'hex'),
				fundingTxid: Buffer.from(txid, 'hex').reverse()
			});
		const anchor = (txid: string, depth: number) => ({
			txid,
			blockHash: 'de'.repeat(32),
			confirmations: depth
		});
		const txid = first.candidate.fundingTxid;
		let current = true;
		await c.observe(
			id,
			txid,
			10,
			async () => {
				current = false;
				return anchor(txid, 3);
			},
			() => current
		);
		expect(c.hasCurrentInclusion(id, txid)).to.equal(false);
		expiredVerification = () => {
			c.suspend(id, txid);
			throw Error('Wallet revoked the old inclusion ticket');
		};
		await c.observe(
			id,
			txid,
			10,
			async () => anchor(txid, 3),
			() => true
		);
		expect(c.status(id, txid)!.available).to.equal(false);
		expiredVerification = undefined;
		await c.observe(
			id,
			txid,
			10,
			async () => anchor(txid, 1),
			() => true
		);
		expect(c.hasCurrentInclusion(id, txid)).to.equal(true);
		expect(c.status(id, txid)?.available).to.equal(false);
		await c.receive(peer, wire(txid));
		await c.observe(
			id,
			txid,
			10,
			async () => anchor(txid, 3),
			() => true
		);
		expect(c.status(id, txid)?.available).to.equal(true);
		c.disconnected(peer);
		expect(c.hasCurrentInclusion(id, txid)).to.equal(true);
		const alternate = second.candidate.fundingTxid;
		await c.receive(peer, wire(alternate));
		let error: unknown;
		try {
			await c.observe(
				id,
				alternate,
				10,
				async () => anchor(alternate, 3),
				() => true
			);
		} catch (e) {
			error = e;
		}
		expect(String(error)).to.match(/competing/);
		expect(c.status(id, alternate)?.available).to.equal(false);
		expect(store.loadAdoptedAssetSpliceReceipt(id)?.finalDigest).to.equal(
			first.finalDigest
		);
	});
	it("a reconnect sends one splice's lock again while the wallet still verifies another with the same peer (#2172)", async () => {
		const { store } = f.devices[0];
		const first = f.evidence(0),
			second = { ...f.otherCandidate(0), finalDigest: 'ca'.repeat(32) };
		for (const e of [first, second]) {
			f.retain(0, e);
			recordAssetSpliceFundingPhase(
				store,
				loadAssetSpliceExitProofs(store, f.id, e.finalDigest)
			);
		}
		const [stalled, answered] = [first, second].map(
			(e) => e.candidate.fundingTxid
		);
		const sent: Buffer[] = [];
		const c = new AssetSpliceConfirmationCoordinator(
			store,
			{
				verifySpliceFunding: (ctx): Promise<void> =>
					ctx.fundingTxid === stalled
						? new Promise<void>(() => {})
						: Promise.resolve()
			},
			() => {},
			(_peer, raw) => sent.push(raw)
		);
		c.restore(f.id);
		const observe = (txid: string): Promise<void> =>
			c.observe(
				f.id,
				txid,
				10,
				async () => ({ txid, blockHash: 'de'.repeat(32), confirmations: 3 }),
				() => true
			);
		void observe(stalled);
		await observe(answered);
		expect(sent).to.have.length(1);
		void c.reconnected(f.devices[1].party.binding.nodeId);
		await new Promise<void>((done) => setImmediate(done));
		expect(sent).to.have.length(2);
		expect(sent[1].equals(sent[0])).to.equal(true);
	});
	it('requires the exact live unspent funding in addition to its historical bilateral adoption', async () => {
		const { store, party } = f.devices[0],
			e = f.evidence(0);
		f.retain(0);
		f.sign(0, f.context(0));
		const manager = new ChannelManager({
			finalOpening: {
				storage: store,
				root: party.root,
				dualFunding: {
					verifySpliceFunding: async () => {},
					confirmSpliceFunding: async () => {}
				}
			},
			persistence: { persist: () => 'committed' }
		} as unknown as IChannelManagerConfig);
		const txid = e.candidate.fundingTxid;
		manager.restoreAssetSpliceWatches(f.id);
		await manager.receiveAssetSpliceLocked(
			f.devices[1].party.binding.nodeId,
			encodeSpliceLockedMessage({
				channelId: Buffer.from(f.id, 'hex'),
				fundingTxid: Buffer.from(txid, 'hex').reverse()
			})
		);
		let reads = 0;
		let headerAvailable = true;
		const prove = async (): Promise<{
			txid: string;
			blockHash: string;
			confirmations: number;
		}> => {
			reads++;
			if (!headerAvailable) throw Error('Asset splice header unavailable');
			return { txid, blockHash: 'b0'.repeat(32), confirmations: 3 };
		};
		const observe = (): Promise<void> =>
			manager.observeAssetSpliceFunding(f.id, txid, 20, prove, () => true);
		await observe();
		expect(store.loadAdoptedAssetSpliceReceipt(f.id)?.finalDigest).to.equal(
			e.finalDigest
		);
		expect(manager.isAssetSpliceFundingAvailable(f.id, txid)).to.equal(false);
		manager.observeFinalFunding(f.id, txid, 20, false);
		expect(manager.isAssetSpliceFundingAvailable(f.id, txid)).to.equal(true);
		headerAvailable = false;
		await manager.retryAssetSpliceLocks(f.id);
		expect(reads).to.equal(1);
		expect(manager.isAssetSpliceFundingAvailable(f.id, txid)).to.equal(true);
		const error = await observe().then(
			() => undefined,
			(cause: Error) => cause.message
		);
		expect(error).to.equal('Asset splice header unavailable');
		expect(manager.isAssetSpliceFundingAvailable(f.id, txid)).to.equal(false);
		headerAvailable = true;
		await observe();
		expect(manager.isAssetSpliceFundingAvailable(f.id, txid)).to.equal(true);
		manager.observeFinalFunding(f.id, txid, undefined, false);
		expect(manager.isAssetSpliceFundingAvailable(f.id, txid)).to.equal(false);
	});
	describe('a close that spends a pending candidate', () => {
		let verifies: number, spent: boolean, manager: ChannelManager;
		let e: ReturnType<typeof f.evidence>, id: Buffer, txid: string;
		const observe = (confirmations = 3): Promise<void> =>
			manager.observeAssetSpliceFunding(
				f.id,
				txid,
				20,
				async () => ({ txid, blockHash: 'b0'.repeat(32), confirmations }),
				() => true
			);
		beforeEach(() => {
			const { store, party } = f.devices[0];
			e = f.evidence(0);
			f.retain(0);
			f.sign(0, f.context(0));
			verifies = 0;
			spent = false;
			manager = new ChannelManager({
				finalOpening: {
					storage: store,
					root: party.root,
					dualFunding: {
						verifySpliceFunding: async () => {
							verifies++;
							if (spent)
								throw Error('Candidate funding has already been spent');
						},
						confirmSpliceFunding: async () => {}
					}
				},
				persistence: { persist: () => 'committed' }
			} as unknown as IChannelManagerConfig);
			manager.restoreFinalOpeningBroadcasts();
			id = Buffer.from(f.id, 'hex');
			txid = e.candidate.fundingTxid;
		});
		it('stops asking the wallet to verify the candidate once the close is seen, and asks again after a reorg removes the close', async () => {
			await observe(1);
			expect(verifies).to.equal(0);
			manager.handleFundingSpent(
				id,
				Transaction.fromHex(e.candidate.remoteCommitment),
				22,
				Buffer.alloc(0)
			);
			spent = true;
			expect(manager.finalOpeningInfo(id)[0].state).to.equal(
				ChannelState.FORCE_CLOSED
			);
			await observe(3);
			await observe(4);
			expect(verifies).to.equal(0);
			// The inclusion that exit selection reads is kept as before.
			expect(
				manager['assetSpliceConfirmation']!.hasCurrentInclusion(f.id, txid, 20)
			).to.equal(true);
			// The peer's lock arriving after the close is taken without asking.
			expect(
				await manager.receiveAssetSpliceLocked(
					f.devices[1].party.binding.nodeId,
					encodeSpliceLockedMessage({
						channelId: id,
						fundingTxid: Buffer.from(txid, 'hex').reverse()
					})
				)
			).to.equal(true);
			expect(verifies).to.equal(0);
			expect(manager.isAssetSpliceFundingAvailable(f.id, txid)).to.equal(false);

			manager.observeFinalFunding(f.id, txid, 20, false);
			spent = false;
			expect(manager.finalOpeningInfo(id)[0].state).not.to.equal(
				ChannelState.FORCE_CLOSED
			);
			await observe(3);
			expect(verifies).to.equal(1);
		});
		it('stops as well for a close still in the mempool, and asks again once the candidate is seen unspent', async () => {
			manager.handleFundingSpent(
				id,
				Transaction.fromHex(e.candidate.localCommitment),
				0,
				Buffer.alloc(0)
			);
			spent = true;
			await observe(3);
			expect(verifies).to.equal(0);
			manager.observeFinalFunding(f.id, txid, 20, false);
			spent = false;
			await observe(3);
			expect(verifies).to.equal(1);
		});
		it('keeps asking when the close spent the original funding output instead', async () => {
			manager.handleFundingSpent(
				id,
				Transaction.fromHex(e.parent.localCommitment),
				22,
				Buffer.alloc(0)
			);
			expect(manager.finalOpeningInfo(id)[0].state).to.equal(
				ChannelState.FORCE_CLOSED
			);
			await observe(3);
			await observe(4);
			expect(verifies).to.equal(2);
		});
		it('leaves an adopted splice to its lock', async () => {
			await manager.receiveAssetSpliceLocked(
				f.devices[1].party.binding.nodeId,
				encodeSpliceLockedMessage({
					channelId: id,
					fundingTxid: Buffer.from(txid, 'hex').reverse()
				})
			);
			await observe(3);
			expect(verifies).to.equal(1);
			expect(manager.hasAssetSpliceWatch(f.id, txid)).to.equal(true);
			expect(
				f.devices[0].store.loadAdoptedAssetSpliceReceipt(f.id)
			).to.not.equal(undefined);
			manager.handleFundingSpent(
				id,
				Transaction.fromHex(e.candidate.remoteCommitment),
				22,
				Buffer.alloc(0)
			);
			await observe(4);
			expect(verifies).to.equal(2);
		});
	});
	describe('a wallet that does not answer (#2172)', () => {
		let manager: ChannelManager, watcher: ChainWatcher;
		let backend: TwoExitBackend;
		let e: ReturnType<typeof f.evidence>, txid: string, outputIndex: number;
		/** The wallet's verifications still out, oldest first. */
		let out: (() => void)[];
		let asked: number, retracted: number;
		let confirmed: string[], errors: string[];
		const tick = async (): Promise<void> => {
			for (let i = 0; i < 5; i++)
				await new Promise<void>((done) => setImmediate(done));
		};
		const block = async (height: number): Promise<void> => {
			backend.newBlock(height);
			await tick();
		};
		const answer = async (): Promise<void> => {
			out.shift()!();
			await tick();
		};
		const peerLocks = (): Promise<boolean> =>
			manager.receiveAssetSpliceLocked(
				f.devices[1].party.binding.nodeId,
				encodeSpliceLockedMessage({
					channelId: Buffer.from(f.id, 'hex'),
					fundingTxid: Buffer.from(txid, 'hex').reverse()
				})
			);
		const watch = (): Promise<void> => {
			const { script, value } = Transaction.fromHex(
				e.candidate.funding.fundingTxHex
			).outs[outputIndex];
			return watcher.watchFinalFundingOutput(
				Buffer.from(f.id, 'hex'),
				txid,
				outputIndex,
				3,
				script,
				value,
				true
			);
		};
		const available = (): boolean =>
			manager.isAssetSpliceFundingAvailable(f.id, txid);
		const spendable = (): boolean => manager['finalTransport']!.hasDepth(f.id);
		beforeEach(async () => {
			const { store, party } = f.devices[0];
			e = f.evidence(0);
			f.retain(0);
			f.sign(0, f.context(0));
			txid = e.candidate.fundingTxid;
			outputIndex = e.candidate.outputIndex;
			out = [];
			asked = 0;
			retracted = 0;
			manager = new ChannelManager({
				finalOpening: {
					storage: store,
					root: party.root,
					dualFunding: {
						verifySpliceFunding: (): Promise<void> => {
							asked++;
							return new Promise((done) => out.push(done));
						},
						confirmSpliceFunding: async (): Promise<void> => {},
						retractSpliceFunding: async (): Promise<void> => {
							retracted++;
						}
					}
				},
				verifyRemoteFundingInput: async () => 'unspent',
				persistence: { persist: () => 'committed' }
			} as unknown as IChannelManagerConfig);
			manager.restoreAssetSpliceWatches(f.id);
			const tx = Transaction.fromHex(e.candidate.funding.fundingTxHex);
			const { script, value } = tx.outs[outputIndex];
			const hash = computeScriptHash(script);
			backend = new TwoExitBackend();
			backend.setTransaction(tx);
			backend.setHistory(hash, [{ txid, height: 20 }]);
			backend.coins.set(hash, [
				{ txid, outputIndex, valueSat: value, height: 20 }
			]);
			backend.getAssetSpliceInclusion =
				async (): Promise<IAssetSpliceAnchor> => ({
					txid,
					blockHash: 'b0'.repeat(32),
					confirmations: 3
				});
			watcher = new ChainWatcher({ backend, channelManager: manager });
			confirmed = [];
			errors = [];
			watcher.on('funding:confirmed', (_id: Buffer, funding: string) =>
				confirmed.push(funding)
			);
			watcher.on('error', (error: Error) => errors.push(error.message));
			await watcher.start();
			backend.newBlock(22);
		});
		afterEach(() => watcher.stop());

		it('holds one call while each block proves the inclusion, and its answer lets the latest block adopt with no block after it', async () => {
			await peerLocks();
			await watch();
			expect(confirmed, 'the first check ends').to.deep.equal([txid]);
			for (let height = 23; height < 28; height++) {
				await block(height);
				expect(asked, 'at block ' + height).to.equal(1);
				expect(
					manager['assetSpliceConfirmation']!.hasCurrentInclusion(
						f.id,
						txid,
						20
					),
					'the inclusion at block ' + height
				).to.equal(true);
			}
			expect(confirmed).to.deep.equal([txid]);
			expect(available()).to.equal(false);
			// The first call's block has passed: its answer locks nothing.
			await answer();
			expect(asked, 'only the latest block asks').to.equal(2);
			expect(f.devices[0].store.loadAdoptedAssetSpliceReceipt(f.id)).to.equal(
				undefined
			);
			await answer();
			expect(available()).to.equal(true);
			expect(spendable()).to.equal(true);
			expect(asked).to.equal(2);
			expect(errors).to.deep.equal([]);
		});
		it('keeps the refresh of an adopted splice open until it answers', async () => {
			await peerLocks();
			await watch();
			await answer();
			expect(spendable()).to.equal(true);
			const refreshing = (): boolean =>
				manager['finalFundingChecks'].get(
					f.id + '/' + txid + ':' + outputIndex
				)?.() === true;
			// The refresh is offered from the manager's own tip.
			manager.handleNewBlock(23);
			await block(23);
			expect(out).to.have.length(1);
			expect(available()).to.equal(false);
			expect(refreshing()).to.equal(true);
			await answer();
			expect(available()).to.equal(true);
			expect(spendable()).to.equal(true);
			expect(refreshing()).to.equal(false);
		});
		it('keeps no caller of a check whose tip has passed', async () => {
			const observe = manager.observeAssetSpliceFunding.bind(manager);
			let open = 0;
			manager.observeAssetSpliceFunding = async (...args): Promise<void> => {
				open++;
				await observe(...args).finally(() => open--);
			};
			await watch();
			for (let height = 23; height < 40; height++) await block(height);
			expect(asked).to.equal(1);
			expect(open, 'the call out and the latest check').to.equal(2);
			await answer();
			await answer();
			expect(open).to.equal(0);
			expect(errors).to.deep.equal([]);
		});
		it('keeps the refresh open when the peer reconnects before its step runs', async () => {
			await peerLocks();
			await watch();
			await answer();
			const refreshing = (): boolean =>
				manager['finalFundingChecks'].get(
					f.id + '/' + txid + ':' + outputIndex
				)?.() === true;
			for (const height of [23, 24]) {
				manager.handleNewBlock(height);
				await block(height);
			}
			void manager['assetSpliceConfirmation']!.reconnected(
				f.devices[1].party.binding.nodeId
			);
			await tick();
			expect(refreshing()).to.equal(true);
			await answer();
			expect(refreshing(), 'the passed block answers').to.equal(true);
			await answer();
			expect(refreshing()).to.equal(false);
			expect(available()).to.equal(true);
		});
		it('keeps the depth of an adopted splice while it verifies again, and drops it once it refuses', async () => {
			const transport = manager['finalTransport']!;
			let resumed = 0;
			Object.assign(transport, { resumeAssetSplice: () => resumed++ });
			transport.opened(f.devices[1].party.binding.nodeId, f.id);
			await peerLocks();
			await watch();
			await answer();
			expect(spendable()).to.equal(true);
			const before = resumed;
			await block(23);
			expect(out).to.have.length(1);
			expect(available(), 'updates wait for the answer').to.equal(false);
			expect(spendable(), 'while it verifies').to.equal(true);
			await answer();
			expect(available()).to.equal(true);
			expect(resumed, 'nothing resumes as on a reconnect').to.equal(before);
			manager['config'].finalOpening!.dualFunding!.verifySpliceFunding =
				async (): Promise<void> => {
					throw new Error('proof not found');
				};
			await block(24);
			expect(errors).to.deep.equal(['proof not found']);
			expect(spendable(), 'after the refusal').to.equal(false);
		});
		it('reports a refresh whose end throws', async () => {
			manager.beginFinalFundingObservation = (): (() => void) => (): void => {
				throw new Error('refresh failed');
			};
			await watch();
			await answer();
			expect(errors).to.deep.equal(['refresh failed']);
		});
		it('does not hold a force close on the mined candidate', async () => {
			await watch();
			await block(23);
			const sent: string[] = [];
			manager.on('broadcast:tx', (raw: Buffer) =>
				sent.push(raw.toString('hex'))
			);
			expect(
				manager.forceClose(Buffer.from(f.id, 'hex'), Buffer.alloc(0)).ok
			).to.equal(true);
			expect(sent).to.deep.equal([e.candidate.localCommitment]);
		});
		it('does not hold the reconciliation of an adopted splice that moved to another block', async () => {
			await peerLocks();
			await watch();
			await answer();
			await block(23);
			expect(out).to.have.length(1);
			backend.getAssetSpliceInclusion =
				async (): Promise<IAssetSpliceAnchor> => ({
					txid,
					blockHash: 'b1'.repeat(32),
					confirmations: 3
				});
			await block(24);
			expect(
				manager['assetSpliceConfirmation']!.status(f.id, txid)!
					.needsReconciliation
			).to.equal(true);
			expect(retracted, 'with the verification still out').to.equal(1);
			await answer();
			await block(25);
			expect(retracted).to.equal(1);
			expect(out, 'the moved funding is not verified').to.deep.equal([]);
			expect(errors).to.deep.equal([]);
		});
		for (const lost of ['verification', 'import'] as const)
			it(`asks again after the watcher restarts, with the ${lost} before it lost`, async () => {
				await peerLocks();
				if (lost === 'import') {
					const host = manager['config'].finalOpening!.dualFunding!;
					const confirm = host.confirmSpliceFunding!;
					host.confirmSpliceFunding = (): Promise<void> => {
						host.confirmSpliceFunding = confirm;
						return new Promise<void>(() => {});
					};
				}
				await watch();
				if (lost === 'import') await answer();
				await block(23);
				expect(asked, 'one call out').to.equal(1);
				watcher.stop();
				await watcher.start();
				backend.newBlock(24);
				// As the node wires it and starts again.
				manager.on('watch:final-opening', (...args) => {
					void watcher.watchFinalFundingOutput(...args);
				});
				manager.restoreFinalOpeningBroadcasts();
				await tick();
				expect(asked).to.equal(2);
				if (lost === 'verification') await answer();
				expect(available(), 'the lost call locks nothing').to.equal(false);
				await answer();
				expect(available()).to.equal(true);
				expect(spendable()).to.equal(true);
				expect(errors).to.deep.equal([]);
			});
		it('does not ask beside a call still out after a failed coin lookup', async () => {
			await watch();
			const listUnspent = backend.listUnspent;
			backend.listUnspent = async (): Promise<never> => {
				throw new Error('backend unavailable');
			};
			await block(23);
			backend.listUnspent = listUnspent;
			await block(24);
			expect(errors).to.deep.equal(['backend unavailable']);
			expect(asked).to.equal(1);
		});
		it('retracts only after an import still out has ended', async () => {
			const host = manager['config'].finalOpening!.dualFunding!;
			let imported!: () => void;
			host.confirmSpliceFunding = (): Promise<void> =>
				new Promise((done) => (imported = done));
			await peerLocks();
			await watch();
			await answer();
			backend.getAssetSpliceInclusion =
				async (): Promise<IAssetSpliceAnchor> => ({
					txid,
					blockHash: 'b1'.repeat(32),
					confirmations: 3
				});
			await block(23);
			expect(retracted).to.equal(0);
			imported();
			await tick();
			expect(retracted).to.equal(1);
		});
		it('does not hold the end of an update, which its answer then takes in', async () => {
			const { store } = f.devices[0];
			const head = store.assetSpliceUpdateHead(f.id);
			store.assetSpliceUpdateHead = (): typeof head => ({
				...head,
				inProgress: { stateNumber: 1n } as typeof head.inProgress
			});
			await peerLocks();
			await watch();
			delete (store as Partial<SqliteStorage>).assetSpliceUpdateHead;
			let ended = false;
			void manager.retryAssetSpliceLocks(f.id).then(() => (ended = true));
			await tick();
			expect(ended).to.equal(true);
			expect(asked).to.equal(1);
			await answer();
			expect(available()).to.equal(true);
			expect(asked).to.equal(1);
		});
		it('reports a refusal, and the next block asks again', async () => {
			await watch();
			const host = manager['config'].finalOpening!.dualFunding!;
			await answer();
			host.verifySpliceFunding = async (): Promise<void> => {
				asked++;
				throw new Error('proof not found');
			};
			await block(23);
			expect(errors).to.deep.equal(['proof not found']);
			await block(24);
			expect(errors).to.have.length(2);
			expect(asked).to.equal(3);
		});
	});
	for (const imports of [true, false])
		it(`a start sends the opening's funding again until a splice is adopted${
			imports ? '' : ', even if its import still fails'
		} (#2172)`, async () => {
			const { store, party } = f.devices[0];
			const e = f.evidence(0),
				txid = e.candidate.fundingTxid;
			f.retain(0);
			f.sign(0, f.context(0));
			const start = (): { manager: ChannelManager; sent: string[] } => {
				const manager = new ChannelManager({
					finalOpening: {
						storage: store,
						root: party.root,
						dualFunding: {
							verifySpliceFunding: async (): Promise<void> => {},
							confirmSpliceFunding: async (): Promise<void> => {
								if (!imports) throw new Error('wallet unavailable');
							}
						}
					},
					persistence: { persist: () => 'committed' }
				} as unknown as IChannelManagerConfig);
				const sent: string[] = [];
				manager.on('broadcast:tx', (raw: Buffer) =>
					sent.push(Transaction.fromBuffer(raw).getId())
				);
				manager.restoreFinalOpeningBroadcasts();
				return { manager, sent };
			};
			const { manager, sent } = start();
			expect(sent).to.deep.equal([e.parent.fundingTxid]);
			await manager.receiveAssetSpliceLocked(
				f.devices[1].party.binding.nodeId,
				encodeSpliceLockedMessage({
					channelId: Buffer.from(f.id, 'hex'),
					fundingTxid: Buffer.from(txid, 'hex').reverse()
				})
			);
			await manager
				.observeAssetSpliceFunding(
					f.id,
					txid,
					20,
					async () => ({
						txid,
						blockHash: 'b0'.repeat(32),
						confirmations: 3
					}),
					() => true
				)
				.catch((error: Error) =>
					expect(error.message).to.equal('wallet unavailable')
				);
			const info = store.loadAssetSpliceFundingInfo(f.id);
			expect(!!info.active).to.equal(imports);
			expect(info.awaitingImport).to.equal(!imports);
			expect(start().sent).to.deep.equal([]);
		});
	for (const exit of [false, true])
		it(`a node that cannot read one channel's splice journal${
			exit ? ', its exit requested,' : ''
		} starts, reports that channel and restores the other (#2222)`, async () => {
			const { store, party, seed, mnemonic } = f.devices[0];
			const other = fs.mkdtempSync(path.join(dir, 'other-'));
			const g = setupAssetSpliceProofs(other, undefined, 4, {
				device: {
					...f.devices[0],
					party: boundParticipant(party.root, 3, party.binding)
				},
				keyIndex: 3
			});
			let node: LightningNode | undefined;
			try {
				g.fundOpening();
				for (const x of [f, g]) {
					x.retain(0);
					x.sign(0, x.context(0));
				}
				// The channel listed first is the one that does not read.
				const [held, live] =
					store.loadFinalOpenings()[0].channelId === f.id ? [f, g] : [g, f];
				if (exit)
					store.requestFinalOpeningExit(
						held.id,
						held.terms[0].parent.getHash(),
						held.terms[0].parentIndex
					);
				const read = store.readAssetSpliceJournal.bind(store);
				store.readAssetSpliceJournal = ((id: string) => {
					if (id === held.id) throw new Error('disk I/O error');
					return read(id);
				}) as typeof store.readAssetSpliceJournal;
				// The whole node: its construction lists the openings for the
				// transport, the aliases and the payment deliveries.
				const storage = nodeStorageView(store);
				const chainBackend = new TestChainBackend(new TestChain());
				const fundingProvider = {
					resolveFinalOpeningInputs: async () => [],
					supportsFixedOutputFees: () => true
				} as unknown as IFundingProvider;
				bindFinalDaemonView(storage, party.root, fundingProvider, chainBackend);
				const versions: Record<PropertyKey, unknown> = {
					version: 1,
					assetSplicePaymentsVersion: 1
				};
				node = LightningNode.fromMnemonic(mnemonic, {
					network: Network.REGTEST,
					seed,
					storage,
					chainBackend,
					fundingProvider,
					peerStorageEnabled: false,
					auxiliaryChannels: {
						provider: referenceProvider(),
						resolveIncoming: () => undefined,
						// Every host method there is, none of which answers.
						dualFunding: new Proxy(versions, {
							get: (v, k): unknown =>
								v[k] ?? (async (): Promise<void> => undefined)
						}) as unknown as IAuxiliaryDualFunding
					}
				});
				const manager = node.getChannelManager();
				const reports: string[] = [],
					watched: string[] = [];
				manager.on('error', (id: Buffer | null, message: string) =>
					reports.push(id?.toString('hex') + ': ' + message)
				);
				manager.on('watch:final-opening', (id: Buffer, txid: string) =>
					watched.push(id.toString('hex') + ': ' + txid)
				);
				// The start runs on from the constructor.
				for (let i = 0; i < 500 && watched.length < 2; i++)
					await new Promise(setImmediate);
				expect(reports).to.deep.equal([held.id + ': disk I/O error']);
				// The held channel's funding is not watched without its splice: a
				// spend by that splice would be read as a close.
				const { parent, candidate } = live.evidence(0);
				expect(watched).to.have.members([
					live.id + ': ' + parent.fundingTxid,
					live.id + ': ' + candidate.fundingTxid
				]);
				const id = Buffer.from(live.id, 'hex');
				manager.handleFundingSpent(
					id,
					Transaction.fromHex(candidate.funding.fundingTxHex),
					20,
					Buffer.alloc(0)
				);
				expect(manager.finalOpeningInfo(id)[0].state).not.to.equal(
					ChannelState.FORCE_CLOSED
				);
			} finally {
				node?.destroy();
				g.devices[1].store.close();
			}
		});
	it('treats an observed splice as funding and force closes the proven unspent candidate below lock depth', async () => {
		const { store, party } = f.devices[0],
			e = f.evidence(0);
		f.retain(0);
		f.sign(0, f.context(0));
		const manager = new ChannelManager({
			finalOpening: { storage: store, root: party.root },
			persistence: { persist: () => 'committed' }
		} as unknown as IChannelManagerConfig);
		const id = Buffer.from(f.id, 'hex');
		manager.restoreAssetSpliceWatches(f.id);
		const spending = Transaction.fromHex(e.candidate.funding.fundingTxHex);
		manager.handleFundingSpent(id, spending, 20, Buffer.alloc(0));
		expect(manager.finalOpeningInfo(id)[0].state).not.to.equal(
			ChannelState.FORCE_CLOSED
		);
		expect(manager.forceClose(id, Buffer.alloc(0)).ok).to.equal(false);
		await manager.observeAssetSpliceFunding(
			f.id,
			spending.getId(),
			20,
			async () => ({
				txid: spending.getId(),
				blockHash: 'b0'.repeat(32),
				confirmations: 1
			}),
			() => true
		);
		manager.observeFinalFunding(f.id, spending.getId(), 20, false);
		const sent: Buffer[] = [];
		manager.on('broadcast:tx', (raw: Buffer) => sent.push(raw));
		expect(manager.forceClose(id, Buffer.alloc(0)).ok).to.equal(true);
		expect(Transaction.fromBuffer(sent[0]).getId()).to.equal(
			Transaction.fromHex(e.candidate.localCommitment).getId()
		);
		manager.handleFundingSpent(
			id,
			Transaction.fromHex(e.candidate.remoteCommitment),
			22,
			Buffer.alloc(0)
		);
		expect(manager.finalOpeningInfo(id)[0].state).to.equal(
			ChannelState.FORCE_CLOSED
		);
	});
	describe('an exit switch that throws (#2169)', () => {
		const FAILED =
			'Exit switch failed: Asset splice close needs one confirmed unspent funding outpoint';
		let manager: ChannelManager, e: ReturnType<typeof f.evidence>;
		let txid: string, sent: Buffer[], reports: string[];
		const recorded = (): string | undefined =>
			f.devices[0].store
				.loadFinalDaemonOpening(f.id)!
				.exitToBroadcast?.toString('hex');
		beforeEach(() => {
			const { store, party } = f.devices[0];
			e = f.evidence(0);
			f.retain(0);
			f.sign(0, f.context(0));
			manager = new ChannelManager({
				finalOpening: { storage: store, root: party.root },
				persistence: { persist: () => 'committed' }
			} as unknown as IChannelManagerConfig);
			manager.restoreAssetSpliceWatches(f.id);
			txid = e.candidate.fundingTxid;
			store.requestFinalOpeningExit(
				f.id,
				Transaction.fromHex(e.parent.localCommitment).ins[0].hash
			);
			sent = [];
			reports = [];
			manager.on('broadcast:tx', (raw: Buffer) => sent.push(raw));
			manager.on('error', (id: Buffer | null, message: string) =>
				reports.push(id?.toString('hex') + ': ' + message)
			);
		});
		it('keeps the requested exit and is reported once, and a later report with a proven inclusion switches', async () => {
			// At a height, with no inclusion proved: neither funding is eligible.
			manager.observeFinalFunding(f.id, txid, 20, false);
			manager.observeFinalFunding(f.id, txid, 20, false);
			expect(reports).to.deep.equal([f.id + ': ' + FAILED]);
			expect(recorded()).to.equal(e.parent.localCommitment);
			expect(sent).to.deep.equal([]);
			await manager.observeAssetSpliceFunding(
				f.id,
				txid,
				20,
				async () => ({
					txid,
					blockHash: 'b0'.repeat(32),
					confirmations: 1
				}),
				() => true
			);
			manager.observeFinalFunding(f.id, txid, 20, false);
			expect(recorded()).to.equal(e.candidate.localCommitment);
			expect(sent.map((raw) => raw.toString('hex'))).to.deep.equal([
				e.candidate.localCommitment
			]);
			expect(reports).to.have.length(1);
		});
		it('is reported when the thrown value cannot be read as text', () => {
			const { store } = f.devices[0];
			const load = store.loadFinalFundingExits;
			store.loadFinalFundingExits = (): never => {
				// String() throws on it.
				throw Object.create(null);
			};
			try {
				manager.observeFinalFunding(f.id, txid, 20, false);
			} finally {
				store.loadFinalFundingExits = load;
			}
			expect(reports).to.deep.equal([
				f.id + ': Exit switch failed: something that could not be read'
			]);
		});
		it('hands the replacement exit to the chain watcher when earlier listeners throw or reject', async () => {
			await manager.observeAssetSpliceFunding(
				f.id,
				txid,
				20,
				async () => ({
					txid,
					blockHash: 'b0'.repeat(32),
					confirmations: 1
				}),
				() => true
			);
			manager.on('broadcast:tx', () => {
				throw new Error('listener failed');
			});
			manager.on('broadcast:tx', () => {
				// String() throws on it.
				throw Object.create(null);
			});
			const rejects = async (): Promise<void> => {
				throw new Error('listener rejected');
			};
			manager.on('broadcast:tx', rejects as () => void);
			const backend = new TwoExitBackend();
			const broadcasts: string[] = [];
			backend.broadcastTransaction = async (hex): Promise<string> => {
				broadcasts.push(hex);
				return Transaction.fromHex(hex).getId();
			};
			// Subscribes after the listeners that throw.
			const watcher = new ChainWatcher({ backend, channelManager: manager });
			try {
				manager.observeFinalFunding(f.id, txid, 20, false);
				manager.observeFinalFunding(f.id, txid, 20, false);
				await new Promise((done) => setImmediate(done));
				expect(recorded()).to.equal(e.candidate.localCommitment);
				expect(broadcasts).to.deep.equal([e.candidate.localCommitment]);
				expect(reports).to.deep.equal([
					f.id + ': Exit broadcast listener failed: listener failed',
					f.id +
						': Exit broadcast listener failed: something that could not be read',
					f.id + ': Exit broadcast listener failed: listener rejected'
				]);
			} finally {
				watcher.stop();
			}
		});
		it('leaves the chain watcher to record the funding depth on the same scan', async () => {
			const tx = Transaction.fromHex(e.candidate.funding.fundingTxHex);
			const outputIndex = e.candidate.funding.fundingOutputIndex;
			const out = tx.outs[outputIndex];
			const hash = computeScriptHash(out.script);
			// No inclusion lookup, so the candidate is never proved.
			const backend = new TwoExitBackend();
			backend.setTransaction(tx);
			backend.setHistory(hash, [{ txid, height: 20 }]);
			backend.coins.set(hash, [
				{ txid, outputIndex, valueSat: out.value, height: 20 }
			]);
			const watcher = new ChainWatcher({ backend, channelManager: manager });
			const confirmed: string[] = [],
				errors: string[] = [];
			watcher.on('funding:confirmed', (_id: Buffer, funding: string) =>
				confirmed.push(funding)
			);
			watcher.on('error', (error: Error) => errors.push(error.message));
			try {
				await watcher.start();
				backend.newBlock(22);
				await watcher.watchFinalFundingOutput(
					Buffer.from(f.id, 'hex'),
					txid,
					outputIndex,
					3,
					out.script,
					out.value,
					true
				);
				expect(confirmed).to.deep.equal([txid]);
				expect(errors).to.deep.equal([]);
				expect(reports).to.deep.equal([f.id + ': ' + FAILED]);
				expect(recorded()).to.equal(e.parent.localCommitment);
			} finally {
				watcher.stop();
			}
		});
	});
});
