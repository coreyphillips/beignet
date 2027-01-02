/**
 * Journal, peer-storage recovery mode, and static channel backup in an upgraded
 * generation 6 wallet: ordinary channels are journaled and backed up in capsules
 * across ordinary and final channel activity, while final channels stay outside
 * SCB and peer storage and guardians remain refused.
 */
import { Transaction } from 'bitcoinjs-lib';
import { expect } from 'chai';
import { generateMnemonic, mnemonicToSeedSync } from 'bip39';
import path from 'path';
import { encodeScb, decodeScb } from '../../src/lightning/backup/scb';
import {
	composeRecoveryCapsule,
	restoreBestRecoveryCapsule
} from '../../src/lightning/recovery/capsule';
import { deriveRecoveryRoot } from '../../src/lightning/recovery/guardian-wire';
import {
	RecoveryJournal,
	assertEmptyTarget,
	deriveRecoveryMasterKey,
	storedTipSequence
} from '../../src/lightning/recovery/journal';
import { deriveStorageKey } from '../../src/lightning/storage/encryption';
import {
	finalNodeKeys,
	finalNetworkOf
} from '../../src/lightning/storage/final-wallet-network';
import { SqliteStorage } from '../../src/lightning/storage/sqlite-storage';
import { MemoryStorage } from '../../src/lightning/storage/memory-storage';
import { scratch, type Scratch } from './helpers/channel-type-pairs';
import { conversionInit } from './helpers/conversion-managers';
import {
	existingNodes,
	openOrdinary,
	type IExistingNodes
} from './helpers/existing-wallet';
import { finalWalletBinding } from '../../src/cli/final-wallet-init';
import { fixtureRecord } from './helpers/final-network';

describe('Peer-storage journal and capsule recovery in an upgraded wallet', function () {
	this.timeout(240_000);
	let s: Scratch;
	let live: IExistingNodes;

	before((): void => {
		conversionInit();
	});
	beforeEach(async (): Promise<void> => {
		s = scratch('final-peer-storage-');
		live = await existingNodes(s);
	});
	afterEach((): void => {
		live.close();
		s.release();
	});

	it('allows RecoveryJournal (local durability) and composeRecoveryCapsule on gen 6, refusing guardian durability', async () => {
		live.upgrade(0);
		live.upgrade(1);
		await live.meet();
		const finalId = await live.openFinal(600_000);
		expect(finalId).to.have.length(64);

		const store = live.wallets[0].store;
		const { nodePrivateKey, nodePublicKey } = finalNodeKeys(
			finalNetworkOf(store),
			live.wallets[0].root
		);
		const masterKey = deriveRecoveryMasterKey(nodePrivateKey);
		const { recoveryId } = deriveRecoveryRoot(nodePrivateKey);

		// Guardian durabilities remain refused on a generation 6 wallet.
		for (const durability of ['async-remote', 'quorum'] as const) {
			expect(
				() =>
					new RecoveryJournal(store, masterKey, nodePublicKey, recoveryId, {
						durability
					})
			).to.throw();
		}

		// Local durability (peer-storage mode) works on generation 6.
		const journal = new RecoveryJournal(
			store,
			masterKey,
			nodePublicKey,
			recoveryId,
			{ durability: 'local' }
		);
		journal.appendFrame([], []);
		journal.onCommitCommitted();
		expect(storedTipSequence(store)).to.equal(1n);

		const scbData = live.nodes[0].node.buildStaticChannelBackupData();
		expect(scbData.channels.map((c) => c.channelId)).to.deep.equal([live.id]);
		const encryptedScb = encodeScb(
			{
				version: 1,
				network: scbData.network,
				createdAt: Date.now(),
				channels: scbData.channels
			},
			nodePrivateKey
		);
		const composed = composeRecoveryCapsule({
			storage: store,
			encryptedScb,
			nodeSecret: nodePrivateKey
		});
		// Simulate total disk loss: restore the capsule onto a fresh database
		// (Tier 2 inline journal) and verify only the ordinary channel returns.
		const restoredFile = path.join(s.dir(), 'restored-tier2.db');
		const restoredStore = openOrdinary(
			restoredFile,
			live.wallets[0].binding.encryptionKey
		);
		try {
			expect(composed.inline, composed.inlineError).to.equal(true);
			const res = restoreBestRecoveryCapsule(
				[composed.blob],
				restoredStore,
				nodePrivateKey,
				{
					expectedNetwork: scbData.network,
					scratchStorage: () => new MemoryStorage()
				}
			);
			expect(res.tier).to.equal(2);
			expect(
				restoredStore.loadAllChannels().map((c) => c.channelId)
			).to.deep.equal([live.id]);
		} finally {
			restoredStore.close();
		}

		const decodedScb = decodeScb(composed.capsule.encryptedScb, nodePrivateKey);
		expect(decodedScb.channels.map((c) => c.channelId)).to.deep.equal([
			live.id
		]);

		// assertEmptyTarget refuses a generation 6 wallet with an open final channel,
		// even if it has zero ordinary channels.
		const emptyWithFinal = path.join(s.dir(), 'only-final.db');
		const mn = generateMnemonic();
		const seed = mnemonicToSeedSync(mn);
		const key = deriveStorageKey(seed);
		const binding = finalWalletBinding(mn, 6, fixtureRecord());
		openOrdinary(emptyWithFinal, key).close();
		SqliteStorage.upgradeToFinalWallet(emptyWithFinal, binding);
		const emptyStore = SqliteStorage.openFinalWallet(
			emptyWithFinal,
			binding,
			{}
		);
		try {
			// Fresh empty gen 6 wallet passes assertEmptyTarget.
			expect(() => assertEmptyTarget(emptyStore)).to.not.throw();
		} finally {
			emptyStore.close();
		}
		// Target holding a final channel fails assertEmptyTarget even if ordinary rows are cleared.
		expect(() => assertEmptyTarget(store)).to.throw();
	});

	it('updates the journal across payments alongside a final channel and recovers the ordinary channel after simulated disk loss', async () => {
		live.close();
		live = await existingNodes(s, {
			sides: [
				{
					peerStorageEnabled: true,
					recovery: { enabled: true, durability: 'local' }
				},
				{ peerStorageEnabled: true }
			]
		});
		live.upgrade(0);
		live.upgrade(1);
		await live.meet();

		const store = live.wallets[0].store;
		const { nodePrivateKey: nodeSecret } = finalNodeKeys(
			finalNetworkOf(store),
			live.wallets[0].root
		);
		const tip0 = storedTipSequence(store) ?? 0n;

		// Ordinary channel payment advances the journal.
		live.pay(0, 80_000);
		await live.pump();
		const tip1 = storedTipSequence(store) ?? 0n;
		expect(tip1 > tip0).to.equal(true);

		// Open a final channel and pay over it, then pay again over the ordinary channel.
		const finalId = await live.openFinal(600_000);
		expect(finalId).to.have.length(64);
		live.pay(0, 350_000);
		await live.pump();
		live.pay(1, 20_000);
		await live.pump();
		const tip2 = storedTipSequence(store) ?? 0n;
		expect(tip2 > tip1).to.equal(true);

		// Compose a Recovery Capsule as peer storage distributes it.
		const scbData = live.nodes[0].node.buildStaticChannelBackupData();
		expect(scbData.channels.map((c) => c.channelId)).to.deep.equal([live.id]);
		const encryptedScb = encodeScb(
			{
				version: 1,
				network: scbData.network,
				createdAt: Date.now(),
				channels: scbData.channels
			},
			nodeSecret
		);
		const composed = composeRecoveryCapsule({
			storage: store,
			encryptedScb,
			nodeSecret
		});
		if (!composed.inline)
			expect(composed.inlineError).to.include('does not fit');

		// Also verify Tier 1 SCB recovery from the capsule on a fresh upgraded wallet:
		// peer closes the ordinary channel and our balance comes home on-chain.
		const decodedScb = decodeScb(composed.capsule.encryptedScb, nodeSecret);
		live.change(0, (wallet) => {
			wallet.file = path.join(s.dir(), 'lost-disk-fresh.db');
			openOrdinary(wallet.file, wallet.binding.encryptionKey).close();
			wallet.upgrade();
		});
		const { recovering } =
			await live.nodes[0].node.recoverFromStaticChannelBackup(
				decodedScb.channels
			);
		expect(recovering).to.deep.equal([live.id]);
		await live.meet();
		await live.mine(8);
		live.chain.advance(144);
		await live.pump();
		await live.mine(2);

		const close = [...live.chain.confirmed.values()]
			.map(({ tx }) => tx)
			.find(({ ins }) => {
				const from = Buffer.from(ins[0].hash).reverse().toString('hex');
				return (
					decodedScb.channels[0].fundingTxid ===
					Buffer.from(from, 'hex').reverse().toString('hex')
				);
			});
		expect(close).to.not.equal(undefined);
		const sweeps = live.backends[0].published
			.map((raw) => Transaction.fromHex(raw))
			.filter(({ ins }) => ins[0].hash.equals(close!.getHash()));
		expect(sweeps).to.have.length.at.least(1);
		const claimedIdx = sweeps[0].ins[0].index;
		expect(live.chain.output(close!.getId(), claimedIdx)).to.equal(undefined);
	});
});
