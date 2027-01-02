/**
 * Starting a generation 6 wallet with a lost, damaged, older, or ahead-of-DB signer
 * using `acceptLostSigner: true`: creates a fresh signer (jumping key index and
 * rotating close root), marks open final channels with finalDataLossKey so nothing
 * is ever signed for them, awaits and claims the peer's on-chain close with wallet
 * keys alone, and keeps ordinary channels and new final channels working.
 */
import { PaymentStatus } from '../../src/lightning/node/types';
import { expect } from 'chai';
import { Transaction } from 'bitcoinjs-lib';
import fs from 'fs';
import path from 'path';
import { finalDataLoss } from '../../src/lightning/storage/final-data-loss';
import { SIGNER_SUFFIX } from '../../src/lightning/storage/final-opening-authority';
import type { FinalWalletError } from '../../src/lightning/storage/final-wallet-format';
import { SqliteStorage } from '../../src/lightning/storage/sqlite-storage';
import { scratch, type Scratch } from './helpers/channel-type-pairs';
import { conversionInit } from './helpers/conversion-managers';
import { type IExistingNodes, existingNodes } from './helpers/existing-wallet';
import { copyWallet } from './helpers/wallet-files';

async function paid(
	live: IExistingNodes,
	from: 0 | 1,
	sats: number
): Promise<void> {
	const payment = live.pay(from, sats);
	await live.pump();
	expect(payment.status(), 'payment from ' + from + ' of ' + sats).to.equal(
		PaymentStatus.COMPLETED
	);
}

function codeOf(fn: () => unknown): { code?: string; channelIds?: string[] } {
	try {
		fn();
	} catch (err) {
		const e = err as FinalWalletError;
		return { code: e.code, channelIds: e.channelIds };
	}
	return {};
}

describe('Lost or damaged signer recovery with acceptLostSigner', function () {
	this.timeout(240_000);
	let s: Scratch;
	before((): void => {
		conversionInit();
	});
	beforeEach((): void => {
		s = scratch('lost-signer-');
	});
	afterEach((): void => s.release());

	it('recovers from a missing signer, marks open final channels as data-loss, claims peer close, and keeps ordinary and new final channels working', async () => {
		const live = await existingNodes(s);
		try {
			await paid(live, 0, 100_000);
			live.upgrade(0);
			live.upgrade(1);
			await live.meet();
			const finalId = await live.openFinal(600_000);
			await paid(live, 0, 320_000);
			await paid(live, 1, 280_000);

			const { file, binding } = live.wallets[0];
			live.nodes[0].close();
			live.wallets[0].store.close();

			// Delete the signer file completely.
			fs.rmSync(file + SIGNER_SUFFIX, { force: true });

			// Without acceptLostSigner: still refused with SIGNER_MISSING.
			expect(
				codeOf(() => SqliteStorage.openFinalWallet(file, binding, {}))
			).to.deep.equal({ code: 'SIGNER_MISSING', channelIds: [finalId] });
			expect(
				codeOf(() =>
					SqliteStorage.openFinalWallet(file, binding, { onlyCopy: true })
				)
			).to.deep.equal({ code: 'SIGNER_MISSING', channelIds: [finalId] });

			// With acceptLostSigner: replaces signer, marks channel with finalDataLossKey.
			const recovered = SqliteStorage.openFinalWallet(file, binding, {
				acceptLostSigner: true
			});
			try {
				expect(recovered.signerAtStart).to.equal('replaced');
				expect(finalDataLoss(recovered, finalId)).to.not.equal(undefined);
				// Never signs or produces a local exit for the lost-signer channel.
				expect(() => recovered.requestFinalOpeningExit(finalId)).to.throw();
			} finally {
				recovered.close();
			}

			// Subsequent plain start (without acceptLostSigner) succeeds cleanly.
			live.wallets[0].store = SqliteStorage.openFinalWallet(file, binding, {});
			expect(live.wallets[0].store.signerAtStart).to.equal('kept');
			live.change(0, () => undefined);

			// List channels succeeds and reports localDataLoss on the final channel.
			const rows = live.nodes[0].node.listChannels();
			const finalRow = rows.find(
				(r) => r.channelId.toString('hex') === finalId
			);
			expect(finalRow?.localDataLoss).to.equal(true);
			expect(
				rows.some((r) => r.channelId.toString('hex') === live.id)
			).to.equal(true);

			// Reconnect: node 0 announces data loss without touching the new signer;
			// peer (node 1) closes on-chain, and node 0 claims its balance with wallet keys alone.
			await live.meet();
			await live.mine(2);
			live.chain.advance(144);
			await live.pump();
			await live.mine(2);

			const closeHash = [...live.chain.confirmed.values()]
				.map(({ tx }) => tx)
				.find((tx) => {
					const opening = live.wallets[0].store.loadFinalOpening(finalId)!;
					const fundingTxid = Transaction.fromHex(opening.fundingTxHex).getId();
					return (
						tx.ins.length === 1 &&
						Buffer.from(tx.ins[0].hash).reverse().toString('hex') ===
							fundingTxid
					);
				});
			expect(closeHash, 'peer close confirmed').to.not.equal(undefined);
			const claimTxs = live.backends[0].published
				.map((raw) => Transaction.fromHex(raw))
				.filter(({ ins }) => ins[0].hash.equals(closeHash!.getHash()));
			expect(claimTxs, 'wallet claimed peer close').to.have.length.at.least(1);

			// Ordinary channel still pays cleanly in both directions.
			await paid(live, 0, 25_000);
			await paid(live, 1, 15_000);

			// A brand-new final channel can be opened with the fresh signer and pays both ways.
			const newFinalId = await live.openFinal(500_000);
			expect(newFinalId).to.not.equal(finalId);
			await paid(live, 0, 350_000);
			await paid(live, 1, 280_000);
		} finally {
			live.close();
		}
	});

	it('recovers from damaged signer, older signer, and WALLET_OUTDATED, preserving signed old signer aside', async () => {
		const live = await existingNodes(s);
		try {
			await paid(live, 0, 100_000);
			live.upgrade(0);
			live.upgrade(1);
			await live.meet();

			const preOpenDir = s.dir();
			const preOpenFile = path.join(preOpenDir, 'pre-open.db');
			await live.wallets[0].store.backupPair(preOpenFile);

			const finalId = await live.openFinal(600_000);
			await paid(live, 0, 320_000);
			const olderDir = s.dir();
			const olderPair = path.join(olderDir, 'older.db');
			await live.wallets[0].store.backupPair(olderPair);

			await paid(live, 1, 280_000);
			const newestDir = s.dir();
			const newestPair = path.join(newestDir, 'newest.db');
			await live.wallets[0].store.backupPair(newestPair);
			const binding = live.wallets[0].binding;
			live.close();

			// 1. Damaged signer.
			const damagedFile = copyWallet(
				newestPair,
				path.join(s.dir(), 'damaged.db')
			);
			fs.writeFileSync(damagedFile + SIGNER_SUFFIX, 'not-a-valid-sqlite-file');
			expect(
				codeOf(() => SqliteStorage.openFinalWallet(damagedFile, binding, {}))
			).to.deep.equal({ code: 'SIGNER_MISSING', channelIds: [finalId] });
			const damagedStore = SqliteStorage.openFinalWallet(damagedFile, binding, {
				acceptLostSigner: true
			});
			try {
				expect(damagedStore.signerAtStart).to.equal('replaced');
				expect(finalDataLoss(damagedStore, finalId)).to.not.equal(undefined);
			} finally {
				damagedStore.close();
			}

			// 2. Older signer (behind DB payments) -> SIGNER_MISSING without flag, replaced + set aside with flag.
			const olderTest = path.join(s.dir(), 'older-test.db');
			fs.copyFileSync(newestPair, olderTest);
			fs.copyFileSync(olderPair + SIGNER_SUFFIX, olderTest + SIGNER_SUFFIX);
			expect(
				codeOf(() =>
					SqliteStorage.openFinalWallet(olderTest, binding, { onlyCopy: true })
				)
			).to.deep.equal({ code: 'SIGNER_MISSING', channelIds: [finalId] });
			const olderStore = SqliteStorage.openFinalWallet(olderTest, binding, {
				acceptLostSigner: true
			});
			try {
				expect(olderStore.signerAtStart).to.equal('replaced');
				expect(finalDataLoss(olderStore, finalId)).to.not.equal(undefined);
				// Old signed signer preserved aside as .opening-signer.1.
				expect(fs.existsSync(olderTest + SIGNER_SUFFIX + '.1')).to.equal(true);
			} finally {
				olderStore.close();
			}

			// 3. Older signer from BEFORE the channel opened (missing enforceable-exit) -> SIGNER_MISSING.
			const preSignerTest = path.join(s.dir(), 'pre-signer.db');
			fs.copyFileSync(newestPair, preSignerTest);
			fs.copyFileSync(
				preOpenFile + SIGNER_SUFFIX,
				preSignerTest + SIGNER_SUFFIX
			);
			expect(
				codeOf(() =>
					SqliteStorage.openFinalWallet(preSignerTest, binding, {
						onlyCopy: true
					})
				)
			).to.deep.equal({ code: 'SIGNER_MISSING', channelIds: [finalId] });

			// 4. WALLET_OUTDATED (older DB before channel opened beside newest signer).
			const outdatedTest = path.join(s.dir(), 'outdated-test.db');
			fs.copyFileSync(preOpenFile, outdatedTest);
			fs.copyFileSync(newestPair + SIGNER_SUFFIX, outdatedTest + SIGNER_SUFFIX);
			expect(
				codeOf(() => SqliteStorage.openFinalWallet(outdatedTest, binding, {}))
			).to.deep.equal({ code: 'WALLET_OUTDATED', channelIds: [finalId] });
			const outdatedStore = SqliteStorage.openFinalWallet(
				outdatedTest,
				binding,
				{ acceptLostSigner: true }
			);
			try {
				expect(outdatedStore.signerAtStart).to.equal('replaced');
				expect(fs.existsSync(outdatedTest + SIGNER_SUFFIX + '.1')).to.equal(
					true
				);
			} finally {
				outdatedStore.close();
			}

			// 5. Healthy signer + acceptLostSigner: does NOT destroy a healthy signer!
			const healthy = copyWallet(newestPair, path.join(s.dir(), 'healthy.db'));
			// Moved healthy signer without onlyCopy still refuses WALLET_MOVED even with acceptLostSigner.
			expect(
				codeOf(() =>
					SqliteStorage.openFinalWallet(healthy, binding, {
						acceptLostSigner: true
					})
				)
			).to.deep.equal({ code: 'WALLET_MOVED', channelIds: [finalId] });
			const boundHealthy = SqliteStorage.openFinalWallet(healthy, binding, {
				onlyCopy: true,
				acceptLostSigner: true
			});
			try {
				expect(boundHealthy.signerAtStart).to.equal('bound');
				expect(finalDataLoss(boundHealthy, finalId)).to.equal(undefined);
			} finally {
				boundHealthy.close();
			}
			const keptHealthy = SqliteStorage.openFinalWallet(healthy, binding, {
				acceptLostSigner: true
			});
			try {
				expect(keptHealthy.signerAtStart).to.equal('kept');
				expect(finalDataLoss(keptHealthy, finalId)).to.equal(undefined);
			} finally {
				keptHealthy.close();
			}
		} finally {
			live.close();
		}
	});
});
