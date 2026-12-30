/**
 * Issue #2319: the host stops being asked `verifySpliceFunding` for an asset
 * splice once a close of its channel is 6 deep, the depth that ends a
 * released conversion, and the splice's inclusion is not looked up then
 * either. An import the host still owes keeps the checks going, and so does
 * a reorg that takes the close back. A tip not known to build on the last one,
 * taller or not, has each splice looked up once more, so one mined again in
 * another block is retracted. A restored channel's host refuses every verify,
 * which is final for the channel in this process: it is asked and reported
 * once, close or none.
 *
 * The world: device 0's manager and a chain watcher over the retained
 * splice, mined at 20 with a lock depth of 3.
 */
import { expect } from 'chai';
import { Transaction } from 'bitcoinjs-lib';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
	ChainWatcher,
	SPLICE_CONFLICT_DEPTH,
	computeScriptHash
} from '../../src/lightning/chain/chain-watcher';
import type { IAssetSpliceAnchor } from '../../src/lightning/channel/asset-splice-lock';
import {
	ChannelManager,
	type IChannelManagerConfig
} from '../../src/lightning/channel/channel-manager';
import { encodeSpliceLockedMessage } from '../../src/lightning/message/splice';
import { setupAssetSpliceProofs } from './helpers/asset-splice-proof-release';
import {
	electrumOver,
	HeaderChain,
	TwoExitBackend
} from './helpers/conversion-two-exits';

const MINED = 20;
const CLOSED = 23;
const RECOVERY = 'ERR_BEIGNET_LN_RECOVERY';
const RECOVERY_TEXT =
	'A restored payout locator cannot confirm or adopt channel funding';

const tick = async (): Promise<void> => {
	for (let i = 0; i < 10; i++)
		await new Promise<void>((resolve): void => {
			setImmediate(resolve);
		});
};

describe("a closed or restored channel's asset splice is not verified at every block (#2319)", function () {
	this.timeout(30000);
	let dir: string, f: ReturnType<typeof setupAssetSpliceProofs>;
	let manager: ChannelManager, watcher: ChainWatcher, backend: TwoExitBackend;
	let txid: string, outputIndex: number, parent: string, script: string;
	let coin: Transaction['outs'][number];
	let tip: number, verifies: number, confirms: number, lookups: number;
	let blockHash: string, retracted: string[];
	let errors: string[];
	let refuseVerify: Error | undefined, refuseConfirm: Error | undefined;
	let heldVerify: Promise<void> | undefined;

	beforeEach(async () => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asset-splice-closed-'));
		f = setupAssetSpliceProofs(dir);
		f.fundOpening();
		f.retain(0);
		f.sign(0, f.context(0));
		const { store, party } = f.devices[0];
		const evidence = f.evidence(0);
		({ fundingTxid: txid, outputIndex } = evidence.candidate);
		parent = evidence.parent.fundingTxid + ':' + evidence.parent.outputIndex;
		coin = Transaction.fromHex(evidence.candidate.funding.fundingTxHex).outs[
			outputIndex
		];
		script = computeScriptHash(coin.script);
		tip = MINED + 2;
		verifies = confirms = lookups = 0;
		blockHash = 'b0'.repeat(32);
		retracted = [];
		errors = [];
		refuseVerify = refuseConfirm = undefined;
		heldVerify = undefined;
		manager = new ChannelManager({
			finalOpening: {
				storage: store,
				root: party.root,
				dualFunding: {
					verifySpliceFunding: async (): Promise<void> => {
						verifies++;
						await heldVerify;
						if (refuseVerify) throw refuseVerify;
					},
					confirmSpliceFunding: async (): Promise<void> => {
						confirms++;
						if (refuseConfirm) throw refuseConfirm;
					},
					retractSpliceFunding: async (ctx: {
						blockHash: string;
					}): Promise<void> => {
						retracted.push(ctx.blockHash);
					}
				}
			},
			verifyRemoteFundingInput: async (): Promise<string> => 'unspent',
			persistence: { persist: () => 'committed' }
		} as unknown as IChannelManagerConfig);
		manager.on('error', (): void => undefined);
		manager.restoreFinalOpeningBroadcasts();
		backend = new TwoExitBackend();
		backend.getAssetSpliceInclusion = async (): Promise<IAssetSpliceAnchor> => {
			lookups++;
			return {
				txid,
				blockHash,
				confirmations: tip - MINED + 1
			};
		};
		unspent();
		watcher = new ChainWatcher({ backend, channelManager: manager });
		watcher.on('error', (e: Error): void => {
			errors.push(e.message);
		});
		// As the node does.
		watcher.on('funding:depth-lost', (id: Buffer, lost?: string): void =>
			manager.forgetFinalFundingConfirmation(id, lost)
		);
		await watcher.start();
	});
	afterEach(() => {
		watcher.stop();
		for (const d of f.devices) d.store.close();
		fs.rmSync(dir, { recursive: true, force: true });
	});

	const unspent = (): void => {
		backend.setHistory(script, [{ txid, height: MINED }]);
		backend.coins.set(script, [
			{ txid, outputIndex, valueSat: coin.value, height: MINED }
		]);
	};
	const closeAt = (height: number): void => {
		const close = new Transaction();
		close.version = 2;
		close.addInput(Buffer.from(txid, 'hex').reverse(), outputIndex);
		close.addOutput(coin.script, coin.value - 1000);
		backend.setTransaction(close);
		backend.setHistory(script, [
			{ txid, height: MINED },
			{ txid: close.getId(), height }
		]);
		backend.coins.set(script, []);
	};
	/** The first check of the splice, at its lock depth. */
	const watch = async (): Promise<void> => {
		manager.handleNewBlock(tip);
		backend.newBlock(tip);
		await watcher.watchFinalFundingOutput(
			Buffer.from(f.id, 'hex'),
			txid,
			outputIndex,
			3,
			coin.script,
			coin.value
		);
		await tick();
	};
	const peerLock = async (): Promise<void> => {
		await manager.receiveAssetSpliceLocked(
			f.devices[1].party.binding.nodeId,
			encodeSpliceLockedMessage({
				channelId: Buffer.from(f.id, 'hex'),
				fundingTxid: Buffer.from(txid, 'hex').reverse()
			})
		);
		await tick();
	};
	/** One block, built on the last one unless said, and what its checks asked. */
	const block = async (
		height = tip + 1,
		linked = height > tip
	): Promise<{ verifies: number; lookups: number }> => {
		const before = { verifies, lookups };
		tip = height;
		backend.newBlock(tip, linked);
		await tick();
		return {
			verifies: verifies - before.verifies,
			lookups: lookups - before.lookups
		};
	};
	const none = { verifies: 0, lookups: 0 };
	const once = { verifies: 1, lookups: 1 };
	const looked = { verifies: 0, lookups: 1 };
	/** Mine the close and every block until it is one short of its depth. */
	const closeBelowDepth = async (): Promise<void> => {
		closeAt(CLOSED);
		await block(CLOSED);
		while (tip - CLOSED + 1 < SPLICE_CONFLICT_DEPTH - 1)
			expect(await block(), 'at tip ' + tip).to.deep.equal(once);
	};
	const available = (): boolean =>
		manager.isAssetSpliceFundingAvailable(f.id, txid);

	it('stops the lookups and the verifies of an adopted splice at the close, 6 deep, and resumes them when a reorg takes the close back', async () => {
		await watch();
		await peerLock();
		expect(available(), 'adopted and imported').to.equal(true);
		await closeBelowDepth();
		for (let i = 0; i < 4; i++)
			expect(await block(), 'at tip ' + tip).to.deep.equal(none);
		expect(errors).to.deep.equal([]);

		unspent();
		await block(tip);
		expect(await block(), 'after the reorg').to.deep.equal(once);
		expect(available()).to.equal(true);
	});

	for (const [chain, rise] of [
		['a replacement chain of the same height', 0],
		['a taller replacement chain', 1]
	] as const) {
		it(`retracts the import of a splice ${chain} mined again at its height, its close still 6 deep, then stops`, async () => {
			await watch();
			await peerLock();
			await closeBelowDepth();
			expect(await block()).to.deep.equal(none);
			const imported = blockHash;
			blockHash = 'b1'.repeat(32);
			expect((await block(tip + rise, false)).lookups).to.equal(1);
			expect(retracted).to.deep.equal([imported]);
			for (let i = 0; i < 3; i++) expect(await block()).to.deep.equal(none);
			expect(retracted, 'asked once').to.have.length(1);
			expect(errors).to.deep.equal([]);
		});

		it(`looks the splice up once more, asks nothing and retracts nothing, when ${chain} keeps it in its block`, async () => {
			await watch();
			await peerLock();
			await closeBelowDepth();
			await block();
			expect(await block(tip + rise, false)).to.deep.equal(looked);
			expect(await block()).to.deep.equal(none);
			expect(retracted).to.deep.equal([]);
		});

		it(`force closes on the splice from the first scan after ${chain} takes back a close 6 deep`, async () => {
			await watch();
			await peerLock();
			await closeBelowDepth();
			expect(await block()).to.deep.equal(none);
			unspent();
			await block(tip + rise, false);
			const { ok, error } = manager.forceClose(
				Buffer.from(f.id, 'hex'),
				Buffer.alloc(0)
			);
			expect({ ok, error }).to.deep.equal({ ok: true, error: undefined });
		});
	}

	it('force closes on the splice from a recheck that finds a close 6 deep taken back before the new tip is known', async () => {
		await watch();
		await peerLock();
		await closeBelowDepth();
		expect(await block()).to.deep.equal(none);
		unspent();
		const before = { verifies, lookups };
		watcher.recheckAllWatches();
		await tick();
		expect({
			verifies: verifies - before.verifies,
			lookups: lookups - before.lookups
		}).to.deep.equal(once);
		expect(available()).to.equal(true);
		const { ok, error } = manager.forceClose(
			Buffer.from(f.id, 'hex'),
			Buffer.alloc(0)
		);
		expect({ ok, error }).to.deep.equal({ ok: true, error: undefined });
	});

	it('keeps checking past the depth until the host answers the import it owes, then stops', async () => {
		refuseConfirm = new Error('Asset splice proofs are not ready to import');
		await watch();
		await peerLock().catch((): void => undefined);
		expect(confirms, 'fixture: the import was refused').to.be.greaterThan(0);
		await closeBelowDepth();
		expect(await block(), 'at depth, import owed').to.deep.equal(once);
		refuseConfirm = undefined;
		const before = confirms;
		expect(await block(), 'the answered ask').to.deep.equal(once);
		expect(confirms - before).to.equal(1);
		expect(await block()).to.deep.equal(none);
	});

	it('verifies a splice found in a block although a close of its parent is recorded at its depth', async () => {
		const stale = new Transaction();
		stale.version = 2;
		const [hash, index] = parent.split(':');
		stale.addInput(Buffer.from(hash, 'hex').reverse(), Number(index));
		stale.addOutput(coin.script, coin.value - 1000);
		tip = MINED + SPLICE_CONFLICT_DEPTH;
		manager.handleNewBlock(tip);
		manager.handleFundingSpent(
			Buffer.from(f.id, 'hex'),
			stale,
			MINED,
			Buffer.alloc(0),
			1
		);
		expect(
			manager.finalOpeningInfo(Buffer.from(f.id, 'hex'))[0]?.state,
			'fixture: the close is recorded'
		).to.equal('FORCE_CLOSED');
		await manager.observeAssetSpliceFunding(
			f.id,
			txid,
			MINED,
			backend.getAssetSpliceInclusion as never,
			(): boolean => true
		);
		expect({ verifies, lookups }).to.deep.equal(once);
	});

	it('asks again at the next block, reporting nothing, after a header or a merkle read the server answered with an error on an open channel (#2383)', async () => {
		// The engine's own lookup over headers that hold the splice at MINED.
		const chain = new HeaderChain(MINED - 5);
		chain.include(txid, MINED, tip);
		const faults = { headers: 0, proofs: 0 };
		const electrum = electrumOver(chain, faults);
		backend.getAssetSpliceInclusion = (
			t,
			h,
			recovery
		): Promise<IAssetSpliceAnchor> => {
			lookups++;
			return electrum.getAssetSpliceInclusion(t, h, recovery);
		};
		await watch();
		await peerLock();
		expect(available(), 'adopted and imported').to.equal(true);
		for (const fault of ['headers', 'proofs'] as const) {
			faults[fault] = 1;
			chain.extend(tip + 1);
			expect(await block(), 'the failed ' + fault + ' read').to.deep.equal(
				looked
			);
			expect(available(), 'until a lookup proves it').to.equal(false);
			chain.extend(tip + 1);
			expect(await block(), 'the next block').to.deep.equal(once);
			expect(available()).to.equal(true);
		}
		expect(errors).to.deep.equal([]);
	});

	it('reports a header read that fails three current checks in a row on an open channel once a row, the channel unavailable meanwhile (#2383)', async () => {
		const chain = new HeaderChain(MINED - 5);
		chain.include(txid, MINED, tip);
		const faults = { headers: 0, proofs: 0 };
		const electrum = electrumOver(chain, faults);
		backend.getAssetSpliceInclusion = (
			t,
			h,
			recovery
		): Promise<IAssetSpliceAnchor> => {
			lookups++;
			return electrum.getAssetSpliceInclusion(t, h, recovery);
		};
		await watch();
		await peerLock();
		const fail = async (): Promise<void> => {
			faults.headers = 1;
			chain.extend(tip + 1);
			expect(await block()).to.deep.equal(looked);
			expect(available()).to.equal(false);
		};
		await fail();
		await fail();
		expect(errors, 'two in a row').to.deep.equal([]);
		await fail();
		expect(errors, 'three in a row').to.deep.equal([
			'Asset splice header unavailable'
		]);
		await fail();
		expect(errors, 'once a row').to.have.length(1);
		chain.extend(tip + 1);
		expect(await block(), 'an answer').to.deep.equal(once);
		expect(available()).to.equal(true);
		for (let n = 0; n < 3; n++) await fail();
		expect(errors, 'the next row').to.have.length(2);
	});

	it("reports an unsettled splice's first proof that fails its header read three checks in a row once, and locks it at the next answer (#2383)", async () => {
		const chain = new HeaderChain(MINED - 5);
		chain.include(txid, MINED, tip);
		const faults = { headers: 3, proofs: 0 };
		const electrum = electrumOver(chain, faults);
		backend.getAssetSpliceInclusion = (
			t,
			h,
			recovery
		): Promise<IAssetSpliceAnchor> => {
			lookups++;
			return electrum.getAssetSpliceInclusion(t, h, recovery);
		};
		await watch();
		expect({ verifies, lookups }, 'the first proof').to.deep.equal(looked);
		chain.extend(tip + 1);
		expect(await block()).to.deep.equal(looked);
		expect(errors, 'two in a row').to.deep.equal([]);
		chain.extend(tip + 1);
		expect(await block()).to.deep.equal(looked);
		expect(errors, 'three in a row').to.deep.equal([
			'Asset splice header unavailable'
		]);
		chain.extend(tip + 1);
		expect(await block(), 'the answer').to.deep.equal(once);
		await peerLock();
		expect(available(), 'adopted and imported').to.equal(true);
		expect(errors, 'once').to.have.length(1);
	});

	it("ends a run of failed reads at an answer of a mempool splice parent's lookup, so only three in a row are emitted (#2383)", async () => {
		// The splice in the mempool, its parent confirmed at PARENT, proved
		// by the engine's own lookup.
		const funding = f.evidence(0).parent.funding;
		const parentTx = Transaction.fromHex(funding.fundingTxHex);
		const PARENT = MINED - 5;
		const chain = new HeaderChain(PARENT - 5);
		chain.include(parentTx.getId(), PARENT, tip);
		const faults = { headers: 0, proofs: 0 };
		const electrum = electrumOver(chain, faults);
		backend.getAssetSpliceInclusion = (
			t,
			h,
			recovery
		): Promise<IAssetSpliceAnchor> => {
			lookups++;
			return electrum.getAssetSpliceInclusion(t, h, recovery);
		};
		backend.coins.set(script, [
			{ txid, outputIndex, valueSat: coin.value, height: 0 }
		]);
		backend.setHistory(script, [{ txid, height: 0 }]);
		backend.setHistory(
			computeScriptHash(parentTx.outs[funding.fundingOutputIndex].script),
			[
				{ txid: parentTx.getId(), height: PARENT },
				{ txid, height: 0 }
			]
		);
		await watch();
		expect({ verifies, lookups }, "the parent's lookup").to.deep.equal(looked);
		const check = async (fail: boolean): Promise<void> => {
			faults.headers = fail ? 1 : 0;
			chain.extend(tip + 1);
			expect(await block()).to.deep.equal(looked);
		};
		for (const fail of [true, true, false, true]) await check(fail);
		expect(errors, 'an answer between').to.deep.equal([]);
		for (const fail of [true, true]) await check(fail);
		expect(errors, 'three in a row').to.deep.equal([
			'Asset splice header unavailable'
		]);
	});

	for (const [where, refusal] of [
		['code', Object.assign(new Error(RECOVERY_TEXT), { code: RECOVERY })],
		['message', new Error(RECOVERY + ': ' + RECOVERY_TEXT)]
	] as const)
		it(`asks and reports a Recovery refusal, by its ${where}, once for the open channel, and looks nothing up once a close is 6 deep`, async () => {
			refuseVerify = refusal;
			await watch();
			expect(verifies).to.equal(1);
			expect(errors).to.deep.equal([refusal.message]);
			// The inclusion still picks the exit a force close takes.
			for (let i = 0; i < 3; i++)
				expect(await block(), 'at tip ' + tip).to.deep.equal(looked);
			expect(available()).to.equal(false);
			await peerLock();
			closeAt(tip + 1);
			for (let i = 0; i < SPLICE_CONFLICT_DEPTH; i++) await block();
			expect(await block()).to.deep.equal(none);
			expect(verifies, 'asked once').to.equal(1);
			expect(errors, 'reported once').to.deep.equal([refusal.message]);
		});

	it('reports a Recovery refusal whose check the close reaching its depth superseded, once', async () => {
		await watch();
		await peerLock();
		closeAt(CLOSED);
		while (tip - CLOSED + 1 < SPLICE_CONFLICT_DEPTH - 2) await block();
		refuseVerify = new Error(RECOVERY + ': ' + RECOVERY_TEXT);
		let answer = (): void => undefined;
		heldVerify = new Promise<void>((resolve): void => {
			answer = resolve;
		});
		expect(await block(), 'one short of the depth').to.deep.equal(once);
		expect(await block(), 'at the depth').to.deep.equal(none);
		answer();
		await tick();
		for (let i = 0; i < 2; i++) expect(await block()).to.deep.equal(none);
		expect(errors).to.deep.equal([refuseVerify.message]);
	});

	for (const [name, refusal] of [
		['any other refusal', new Error('Asset proofs are syncing')],
		[
			'a refusal whose longer code starts with the Recovery one',
			Object.assign(new Error(RECOVERY + '_PENDING: try again'), {
				code: RECOVERY + '_PENDING'
			})
		]
	] as const)
		it(`asks again at the next block after ${name}`, async () => {
			refuseVerify = refusal;
			await watch();
			expect((await block()).verifies).to.equal(1);
			expect(errors).to.deep.equal([refusal.message, refusal.message]);
		});
});
