import { expect } from 'chai';
import { Transaction } from 'bitcoinjs-lib';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { AssetSpliceTipChangedError } from '../../src/lightning/chain/asset-splice-inclusion';
import {
	ChannelManager,
	type IChannelManagerConfig
} from '../../src/lightning/channel/channel-manager';
import { encodeSpliceLockedMessage } from '../../src/lightning/message/splice';
import { setupAssetSpliceProofs } from './helpers/asset-splice-proof-release';
import { closeOf } from './helpers/conversion-two-exits';

/** An adopted asset splice's depth gate after the peer's lock, after a lookup the tip moved under (#2300, #2286) and after a mined close of its parent (#2364). */
describe('an asset splice depth gate after the lock (#2300, #2286)', function () {
	this.timeout(30000);
	let dir: string, f: ReturnType<typeof setupAssetSpliceProofs>;
	beforeEach(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asset-splice-gate-'));
		f = setupAssetSpliceProofs(dir);
		f.fundOpening();
	});
	afterEach(() => {
		for (const d of f.devices) d.store.close();
		fs.rmSync(dir, { recursive: true, force: true });
	});

	/** Device 0's manager over the retained and signed splice, its watch restored. */
	const managerOf = (): { manager: ChannelManager; txid: string } => {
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
			// With a funding input check the manager runs the opening
			// transport, whose depth gate the listing reads.
			verifyRemoteFundingInput: async (): Promise<string> => 'unspent',
			persistence: { persist: () => 'committed' }
		} as unknown as IChannelManagerConfig);
		manager.restoreAssetSpliceWatches(f.id);
		return { manager, txid: e.candidate.fundingTxid };
	};
	const gate = (manager: ChannelManager): boolean =>
		(
			manager as unknown as {
				finalTransport: { hasDepth(id: string): boolean };
			}
		).finalTransport.hasDepth(f.id);
	const peerLock = (manager: ChannelManager, txid: string): Promise<boolean> =>
		manager.receiveAssetSpliceLocked(
			f.devices[1].party.binding.nodeId,
			encodeSpliceLockedMessage({
				channelId: Buffer.from(f.id, 'hex'),
				fundingTxid: Buffer.from(txid, 'hex').reverse()
			})
		);
	/** The splice at its lock depth, proved and locked on our side, before the peer's lock arrives. */
	const lockedLocally = async (
		manager: ChannelManager,
		txid: string,
		prove: () => Promise<{
			txid: string;
			blockHash: string;
			confirmations: number;
		}>
	): Promise<void> => {
		await manager.observeAssetSpliceFunding(f.id, txid, 20, prove, () => true);
		manager.handleFundingConfirmed(Buffer.from(f.id, 'hex'), txid);
		manager.observeFinalFunding(f.id, txid, 20, false);
	};

	it("opens the gate as soon as the peer's splice_locked completes an adoption that the lock block's check could not (#2300)", async () => {
		const { manager, txid } = managerOf();
		let reads = 0;
		const prove = async (): Promise<{
			txid: string;
			blockHash: string;
			confirmations: number;
		}> => {
			reads++;
			return { txid, blockHash: 'b0'.repeat(32), confirmations: 3 };
		};
		await lockedLocally(manager, txid, prove);
		// The lock block's check: proved and at depth, but not adopted, so
		// the gate the listing reads stays shut.
		expect(reads).to.equal(1);
		expect(manager.isAssetSpliceFundingAvailable(f.id, txid)).to.equal(false);
		expect(gate(manager)).to.equal(false);
		// The peer's lock completes the adoption with no block and no other
		// chain check: the gate opens at once.
		expect(await peerLock(manager, txid)).to.equal(true);
		expect(
			f.devices[0].store.loadAdoptedAssetSpliceReceipt(f.id)?.finalDigest
		).to.equal(f.evidence(0).finalDigest);
		expect(manager.isAssetSpliceFundingAvailable(f.id, txid)).to.equal(true);
		expect(gate(manager)).to.equal(true);
	});

	/** A block takes the splice's place with another spend of the opening. */
	const closedInstead = (
		manager: ChannelManager
	): { close: string; parent: { txid: string; outputIndex: number } } => {
		const opening = f.devices[0].store.loadFinalOpening(f.id)!;
		const parent = Transaction.fromHex(opening.fundingTxHex);
		const close = new Transaction();
		close.addInput(parent.getHash(), opening.fundingOutputIndex);
		close.addOutput(Buffer.from('0014' + '22'.repeat(20), 'hex'), 1000);
		manager.handleFundingSpent(
			Buffer.from(f.id, 'hex'),
			close,
			21,
			Buffer.from('0014' + 'cd'.repeat(20), 'hex')
		);
		return {
			close: close.getId(),
			parent: {
				txid: parent.getId(),
				outputIndex: opening.fundingOutputIndex
			}
		};
	};

	it("keeps a mined close of the splice's parent, and the gate shut, over the depth and the sighting the splice had before (#2364)", async () => {
		const { manager, txid } = managerOf();
		// A start sets the opening's asset marker, which clears a close.
		manager.restoreFinalOpeningBroadcasts();
		const prove = async (): Promise<{
			txid: string;
			blockHash: string;
			confirmations: number;
		}> => ({ txid, blockHash: 'b0'.repeat(32), confirmations: 3 });
		await lockedLocally(manager, txid, prove);
		await peerLock(manager, txid);
		expect(gate(manager), 'the splice adopted').to.equal(true);

		// The splice's watch has not read that block yet.
		const { close, parent } = closedInstead(manager);
		const closed = (label: string): void => {
			expect(closeOf(manager, f.id)?.txid, label + ': the close').to.equal(
				close
			);
			expect(gate(manager), label + ': the gate').to.equal(false);
		};
		closed('the close');
		manager.observeFinalFunding(f.id, parent.txid, undefined, false);
		closed("the opening's watch reports");
		manager.observeFinalFunding(f.id, txid, 0, true);
		closed('the splice is reported in the mempool');

		manager.observeFinalFunding(f.id, txid, 20, false);
		expect(closeOf(manager, f.id), 'the splice in a block').to.equal(undefined);
		expect(gate(manager), 'the splice in a block').to.equal(true);
	});

	for (const adopted of [false, true])
		it(`drops that close once a scan of the parent found the ${
			adopted ? 'adopted' : 'pending'
		} splice in its place, and keeps the gate shut (#2364)`, async () => {
			const { manager, txid } = managerOf();
			const id = Buffer.from(f.id, 'hex');
			manager.restoreFinalOpeningBroadcasts();
			if (adopted) {
				await lockedLocally(manager, txid, async () => ({
					txid,
					blockHash: 'b0'.repeat(32),
					confirmations: 3
				}));
				await peerLock(manager, txid);
			} else manager.observeFinalFunding(f.id, txid, 0, true);
			const { close, parent } = closedInstead(manager);
			manager.observeFinalFunding(f.id, txid, undefined, false);
			manager.forgetFinalFundingConfirmation(id, txid);

			// A reorganisation puts the splice back in the mempool. Its report
			// alone can be older than the close.
			const sighted = (): void =>
				manager.observeFinalFunding(f.id, txid, 0, !adopted);
			sighted();
			expect(closeOf(manager, f.id)?.txid, 'its report').to.equal(close);
			manager.handleFundingSpendAbsent(id, {
				...parent,
				expectedSpendTxid: txid
			});
			sighted();
			expect(closeOf(manager, f.id), 'after the scan').to.equal(undefined);
			expect(gate(manager), 'in the mempool').to.equal(false);
		});

	describe('a lookup the tip moved under (#2286)', () => {
		/** An adopted and available splice, and a lookup that throws the next `fails` errors given. */
		const adopted = async (): Promise<{
			manager: ChannelManager;
			txid: string;
			observe: (fails: Error[], stale?: () => void) => Promise<string>;
			reads: () => number;
		}> => {
			const { manager, txid } = managerOf();
			let reads = 0;
			let queue: Error[] = [];
			let onFail: (() => void) | undefined;
			const prove = async (): Promise<{
				txid: string;
				blockHash: string;
				confirmations: number;
			}> => {
				reads++;
				const fail = queue.shift();
				if (fail) {
					onFail?.();
					throw fail;
				}
				return { txid, blockHash: 'b0'.repeat(32), confirmations: 3 };
			};
			let current = true;
			await lockedLocally(manager, txid, prove);
			await peerLock(manager, txid);
			expect(manager.isAssetSpliceFundingAvailable(f.id, txid)).to.equal(true);
			const observe = async (
				fails: Error[],
				stale?: () => void
			): Promise<string> => {
				queue = [...fails];
				onFail = stale;
				current = true;
				return manager
					.observeAssetSpliceFunding(f.id, txid, 20, prove, () => current)
					.then(
						() => 'resolved',
						(error: Error) => error.message
					);
			};
			return {
				manager,
				txid,
				observe: (fails, stale) =>
					observe(
						fails,
						stale &&
							((): void => {
								current = false;
								stale();
							})
					),
				reads: () => reads
			};
		};

		it('asks again at once and stays available when the tip moved under one lookup', async () => {
			const a = await adopted();
			const before = a.reads();
			expect(await a.observe([new AssetSpliceTipChangedError()])).to.equal(
				'resolved'
			);
			expect(a.reads() - before).to.equal(2);
			expect(a.manager.isAssetSpliceFundingAvailable(f.id, a.txid)).to.equal(
				true
			);
		});

		it('asks at most three times, then the refusal stands and the splice is not available until the next check', async () => {
			const a = await adopted();
			const before = a.reads();
			const moved = (): AssetSpliceTipChangedError =>
				new AssetSpliceTipChangedError();
			expect(await a.observe([moved(), moved(), moved(), moved()])).to.equal(
				'The accepted tip or server changed during asset splice verification'
			);
			expect(a.reads() - before).to.equal(3);
			expect(a.manager.isAssetSpliceFundingAvailable(f.id, a.txid)).to.equal(
				false
			);
			// The next check proves it again.
			expect(await a.observe([])).to.equal('resolved');
			expect(a.manager.isAssetSpliceFundingAvailable(f.id, a.txid)).to.equal(
				true
			);
		});

		it('does not ask again for any other failure, nor once the observation is stale', async () => {
			const a = await adopted();
			let before = a.reads();
			expect(
				await a.observe([new Error('Asset splice header unavailable')])
			).to.equal('Asset splice header unavailable');
			expect(a.reads() - before).to.equal(1);
			expect(a.manager.isAssetSpliceFundingAvailable(f.id, a.txid)).to.equal(
				false
			);
			before = a.reads();
			expect(
				await a.observe([new AssetSpliceTipChangedError()], () => {})
			).to.equal(
				'The accepted tip or server changed during asset splice verification'
			);
			expect(a.reads() - before).to.equal(1);
		});
	});
});
