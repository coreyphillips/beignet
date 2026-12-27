/**
 * #2311: a splice that ended gives its own wallet inputs back to the
 * device, so the coin can fund another channel. A plain attempt ends at its
 * abort, which is only taken before our witness leaves. A signed one, plain
 * or asset, ends when a close of its parent is 6 blocks deep.
 */
import { expect } from 'chai';
import fs from 'fs';
import os from 'os';
import path from 'path';
import sinon from 'sinon';
import { payments, Transaction } from 'bitcoinjs-lib';
import {
	ChannelManager,
	type IChannelManagerConfig
} from '../../src/lightning/channel/channel-manager';
import { getPublicKey } from '../../src/lightning/crypto/ecdh';
import { MessageType } from '../../src/lightning/message/types';
import type { IFundingProvider } from '../../src/lightning/node/types';
import { finalBranchReaders } from '../../src/lightning/storage/final-branch-readers';
import { SqliteStorage } from '../../src/lightning/storage/sqlite-storage';
import { setupAssetSpliceProofs } from './helpers/asset-splice-proof-release';
import { scratch } from './helpers/channel-type-pairs';
import {
	bindProbe,
	deviceOf,
	releaseSlots,
	TRANSCRIPT_CHANGED
} from './helpers/conversion-input-release';
import {
	adoptBoth,
	ERA_SPLICE_OUT,
	lockRun,
	setEraProvider,
	settleLong
} from './helpers/conversion-lock';
import { boundParticipant } from './helpers/final-opening-signing';
import {
	fundReadyPair,
	generateSide,
	walletSigner,
	type Side
} from './helpers/final-update-pair';

const BOUND = 'throws: ' + TRANSCRIPT_CHANGED;
const CLOSE_HEIGHT = 100;

function managerOf(store: SqliteStorage, side: Side): ChannelManager {
	return new ChannelManager({
		finalOpening: { storage: store, root: side.root },
		verifyRemoteFundingInput: async () => 'unspent',
		persistence: { persist: () => 'committed' }
	} as unknown as IChannelManagerConfig);
}

/** The manager's scan reports `spend` at the close height, at each tip in turn. */
function report(
	manager: ChannelManager,
	id: string,
	spend: Transaction,
	tip: number,
	height = CLOSE_HEIGHT
): void {
	manager.handleNewBlock(tip);
	manager.handleFundingSpent(
		Buffer.from(id, 'hex'),
		spend,
		height,
		Buffer.alloc(0)
	);
}

/** Some close of the funding output `index` of `funding`. */
function closeOf(funding: Transaction, index: number): Transaction {
	const tx = new Transaction();
	tx.addInput(funding.getHash(), index);
	tx.addOutput(payments.p2wpkh({ hash: Buffer.alloc(20, 9) }).output!, 1000);
	return tx;
}

describe('An ended splice releases its wallet inputs (#2311)', function () {
	this.timeout(120000);
	let dir: string;
	beforeEach(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'splice-input-release-'));
	});
	afterEach(() => {
		sinon.restore();
		fs.rmSync(dir, { recursive: true, force: true });
	});

	describe('a plain splice', () => {
		let id: string,
			a: SqliteStorage,
			b: SqliteStorage,
			alice: Side,
			bob: Side,
			coin: Transaction;
		const outpoint = (): string => coin.getId() + ':0';
		const reopen = (): void => {
			a.close();
			a = SqliteStorage.openFinalWallet(path.join(dir, 'a'), alice.binding);
		};
		const session = (
			channel = id
		): ReturnType<SqliteStorage['finalSpliceSession']> =>
			a.finalSpliceSession(channel, alice.root);
		const attemptKey = (n: number): string =>
			'wallet-release/splice/' +
			id +
			'/' +
			a.loadFinalSpliceAttempts(id)[n].intent.localFundingKeyIndex;

		beforeEach(() => {
			alice = generateSide();
			bob = generateSide();
			a = SqliteStorage.createFinalWallet(path.join(dir, 'a'), alice.binding);
			b = SqliteStorage.createFinalWallet(path.join(dir, 'b'), bob.binding);
			id = fundReadyPair(a, b, alice, bob);
			coin = walletCoin(55);
		});
		afterEach(() => {
			a.close();
			b.close();
		});

		function walletCoin(tag: number): Transaction {
			const tx = new Transaction();
			tx.addInput(Buffer.alloc(32, tag), 1);
			tx.addOutput(
				payments.p2wpkh({
					pubkey: alice.keys.channelBasepoints.fundingPubkey
				}).output!,
				17000
			);
			return tx;
		}
		function begin(channel = id): void {
			session(channel).begin(true, {
				localDelta: '10000',
				feeBudget: '500',
				feerate: 253,
				locktime: 0,
				inputs: [{ prevTxHex: coin.toHex(), vout: 0, sequence: 0xfffffffd }],
				outputs: [
					{
						value: '6500',
						script: coin.outs[0].script.toString('hex')
					}
				]
			});
		}

		/** Splice the coin in until alice's wallet is asked, and answer with `sign`. */
		function spliceIn(sign: 'refuses' | 'signs'): void {
			begin();
			b.finalSpliceSession(id, bob.root).begin(false, {
				localDelta: '0',
				feeBudget: '0',
				feerate: 1,
				locktime: 0,
				inputs: [],
				outputs: []
			});
			for (let round = 0; round < 40; round++)
				for (const ours of [true, false]) {
					const self = ours ? session() : b.finalSpliceSession(id, bob.root);
					const peer = ours ? b.finalSpliceSession(id, bob.root) : session();
					let step = self.next();
					if (step?.verify && ours) {
						const index = step.verify.candidate.localInputs[0];
						if (sign === 'refuses') {
							expect(() =>
								self.next(() => {
									throw new Error('wallet is locked');
								})
							).to.throw('wallet is locked');
							return;
						}
						step = self.next(
							walletSigner(alice.keys.fundingPrivkey, index, [])
						);
					} else if (step?.verify) step = self.next(() => []);
					if (step?.wire) {
						peer.receive(step.wire);
						if (ours && step.wire.type === MessageType.TX_SIGNATURES) return;
					}
				}
			throw new Error('The splice never reached the wallet');
		}
		/** Splice the coin in, signed, and lock it on both sides. */
		function adopt(): void {
			spliceIn('signs');
			session().next();
			const child = Transaction.fromHex(
				a.loadFinalSpliceAttempts(id).at(-1)!.funded!
			).getId();
			const theirs = b.finalSpliceSession(id, bob.root);
			theirs.next();
			theirs.receive(session().lock(child)!);
			session().receive(theirs.lock(child)!);
			expect(session().next(undefined, child)?.adopted).to.equal(child);
			theirs.next(undefined, child);
		}
		/** End alice's attempt. Bob, who signs first here, keeps his. */
		function abort(): void {
			session().abort('funding unavailable');
			session().releasedInputs();
		}

		it('frees the coin at the abort, once', () => {
			spliceIn('refuses');
			expect(bindProbe(a, outpoint())).to.equal(BOUND);
			abort();
			expect(releaseSlots(a)).to.deep.equal([attemptKey(0)]);
			expect(bindProbe(a, outpoint())).to.equal('binds');
			// The other holder keeps it: no later start releases the attempt again.
			reopen();
			expect(bindProbe(a, outpoint())).to.equal(BOUND);
		});

		it('completes a release cut off after the abort at the next start', () => {
			spliceIn('refuses');
			sinon
				.stub(deviceOf(a), 'releaseFundingInputs')
				.throws(new Error('device cut off'));
			abort();
			expect(a.loadFinalSpliceAttempts(id)[0].aborted).to.be.a('string');
			expect(bindProbe(a, outpoint())).to.equal(BOUND);
			sinon.restore();
			reopen();
			expect(releaseSlots(a)).to.deep.equal([attemptKey(0)]);
			expect(bindProbe(a, outpoint())).to.equal('binds');
		});

		it('leaves a coin a later attempt of the same parent holds bound until that one ends', () => {
			spliceIn('refuses');
			sinon
				.stub(deviceOf(a), 'releaseFundingInputs')
				.throws(new Error('device cut off'));
			abort();
			sinon.restore();
			begin();
			reopen();
			expect(releaseSlots(a)).to.deep.equal([attemptKey(0)]);
			expect(bindProbe(a, outpoint())).to.equal(BOUND);
			abort();
			expect(bindProbe(a, outpoint())).to.equal('binds');
		});

		it('completes a cut off release while another channel holds the coin', () => {
			spliceIn('refuses');
			sinon
				.stub(deviceOf(a), 'releaseFundingInputs')
				.throws(new Error('device cut off'));
			abort();
			sinon.restore();
			const carol = generateSide();
			const c = SqliteStorage.createFinalWallet(
				path.join(dir, 'c'),
				carol.binding
			);
			try {
				begin(
					fundReadyPair(
						a,
						c,
						boundParticipant(alice.root, 2, alice.binding),
						carol
					)
				);
			} finally {
				c.close();
			}
			expect([...a.loadFinalSpliceWalletOutpoints()]).to.deep.equal([
				outpoint()
			]);
			reopen();
			expect(releaseSlots(a)).to.deep.equal([attemptKey(0)]);
			expect(bindProbe(a, outpoint())).to.equal('binds');
		});

		it('frees an adopted splice a reorg undid, once a close of its parent is 6 blocks deep', () => {
			const close = Transaction.fromBuffer(a.loadFinalOpeningExit(id)!);
			adopt();
			const manager = managerOf(a, alice);
			report(manager, id, close, CLOSE_HEIGHT + 4);
			expect(bindProbe(a, outpoint())).to.equal(BOUND);
			expect([...a.loadFinalSpliceWalletOutpoints()]).to.deep.equal([
				outpoint()
			]);
			report(manager, id, close, CLOSE_HEIGHT + 5);
			expect([...a.loadFinalSpliceWalletOutpoints()]).to.deep.equal([]);
			expect(bindProbe(a, outpoint())).to.equal('binds');
		});

		it('frees the splices built on one a close of its parent undid', () => {
			const close = Transaction.fromBuffer(a.loadFinalOpeningExit(id)!);
			const coins: string[] = [];
			for (const tag of [56, 57]) {
				coin = walletCoin(tag);
				adopt();
				coins.push(outpoint());
			}
			coin = walletCoin(58);
			spliceIn('signs');
			coins.push(outpoint());
			const manager = managerOf(a, alice);
			report(manager, id, close, CLOSE_HEIGHT + 4);
			for (const o of coins) expect(bindProbe(a, o)).to.equal(BOUND);
			report(manager, id, close, CLOSE_HEIGHT + 5);
			expect([...a.loadFinalSpliceWalletOutpoints()]).to.deep.equal([]);
			reopen();
			expect([...a.loadFinalSpliceWalletOutpoints()]).to.deep.equal([]);
			for (const o of coins) expect(bindProbe(a, o)).to.equal('binds');
		});

		it('frees only the splices built on the one a close spends', () => {
			adopt();
			const kept = outpoint();
			const { funding } = a.loadFinalSpliceAttempts(id)[0].candidate!;
			const close = closeOf(
				Transaction.fromHex(funding.fundingTxHex),
				funding.fundingOutputIndex
			);
			coin = walletCoin(56);
			spliceIn('signs');
			report(managerOf(a, alice), id, close, CLOSE_HEIGHT + 5);
			expect(bindProbe(a, kept)).to.equal(BOUND);
			expect(bindProbe(a, outpoint())).to.equal('binds');
		});

		it('frees a signed splice once a close of its parent is 6 blocks deep', () => {
			spliceIn('signs');
			expect(() => session().abort('too late')).to.throw(/publishable/);
			const manager = managerOf(a, alice);
			const close = Transaction.fromBuffer(a.loadFinalOpeningExit(id)!);
			report(manager, id, close, CLOSE_HEIGHT + 4);
			expect(releaseSlots(a)).to.deep.equal([]);
			expect(bindProbe(a, outpoint())).to.equal(BOUND);
			expect([...a.loadFinalSpliceWalletOutpoints()]).to.deep.equal([
				outpoint()
			]);

			report(manager, id, close, CLOSE_HEIGHT + 5);
			const parent = Transaction.fromHex(
				a.loadFinalOpening(id)!.fundingTxHex
			).getId();
			expect(releaseSlots(a)).to.deep.equal([
				`wallet-release/splice-parent/${id}/${parent}/${
					a.loadFinalOpening(id)!.fundingOutputIndex
				}`
			]);
			expect([...a.loadFinalSpliceWalletOutpoints()]).to.deep.equal([]);
			expect(bindProbe(a, outpoint())).to.equal('binds');
			reopen();
			expect([...a.loadFinalSpliceWalletOutpoints()]).to.deep.equal([]);
		});

		it('keeps the inputs of a splice that confirms', () => {
			spliceIn('signs');
			const splice = Transaction.fromHex(
				a.loadFinalSpliceAttempts(id)[0].candidate!.funding.fundingTxHex
			);
			report(managerOf(a, alice), id, splice, CLOSE_HEIGHT + 20);
			expect(releaseSlots(a)).to.deep.equal([]);
			expect(bindProbe(a, outpoint())).to.equal(BOUND);
		});

		it('refuses to bind for a splice of a closed parent', () => {
			spliceIn('refuses');
			report(
				managerOf(a, alice),
				id,
				Transaction.fromBuffer(a.loadFinalOpeningExit(id)!),
				CLOSE_HEIGHT + 5
			);
			expect(() => session().next(() => [])).to.throw(
				'Funding attempt has ended'
			);
			expect(bindProbe(a, outpoint())).to.equal('binds');
		});
	});

	it('frees a splice built on a conversion a close of its parent undid', async () => {
		const s = scratch('splice-input-release-');
		try {
			const r = await lockRun(s, 'asset');
			await adoptBoth(r);
			const store = r.p.stores[0];
			const key = Buffer.alloc(32, 21);
			const { output } = payments.p2wpkh({ pubkey: getPublicKey(key) });
			const coin = new Transaction();
			coin.addInput(Buffer.alloc(32, 58), 0);
			coin.addOutput(output!, 17000);
			const outpoint = coin.getId() + ':0';
			setEraProvider(r.p);
			const [manager] = r.p.managers;
			manager.setFundingProvider({
				resolveFinalSpliceInputs:
					async (): Promise<ReturnType<typeof walletSigner>> =>
					(tx, indices, prevouts) =>
						walletSigner(key, indices[0], [])(tx, indices, prevouts)
			} as unknown as IFundingProvider);
			manager.startFinalSplice(r.p.channelId, {
				...ERA_SPLICE_OUT,
				localDelta: '10000',
				inputs: [{ prevTxHex: coin.toHex(), vout: 0, sequence: 0xfffffffd }],
				outputs: [{ value: '6500', script: output!.toString('hex') }]
			});
			await settleLong(r.p);
			expect([...store.loadFinalSpliceWalletOutpoints()]).to.include(outpoint);
			expect(bindProbe(store, outpoint)).to.equal(BOUND);
			const opening = store.loadFinalOpening(r.p.id)!;
			const height = r.height + 100;
			report(
				manager,
				r.p.id,
				closeOf(
					Transaction.fromHex(opening.fundingTxHex),
					opening.fundingOutputIndex
				),
				height + 5,
				height
			);
			expect([...store.loadFinalSpliceWalletOutpoints()]).not.to.include(
				outpoint
			);
			expect(bindProbe(store, outpoint)).to.equal('binds');
		} finally {
			s.release();
		}
	});

	describe('an asset splice', () => {
		let f: ReturnType<typeof setupAssetSpliceProofs>;
		beforeEach(() => {
			f = setupAssetSpliceProofs(dir);
			f.fundOpening();
			f.retain(0);
			f.sign(0, f.context(0));
		});
		afterEach(() => {
			for (const d of f.devices) d.store.close();
		});

		it('frees a signed splice and its reservation once a close of its parent is 6 blocks deep', () => {
			const { store, party } = f.devices[0];
			const e = f.evidence(0);
			const [outpoint] = [...store.loadFinalSpliceWalletOutpoints()];
			expect(outpoint).to.be.a('string');
			const manager = managerOf(store, party);
			const close = Transaction.fromHex(e.parent.remoteCommitment);
			report(manager, f.id, close, CLOSE_HEIGHT + 4);
			expect(bindProbe(store, outpoint)).to.equal(BOUND);

			report(manager, f.id, close, CLOSE_HEIGHT + 5);
			expect(releaseSlots(store)).to.deep.equal([
				`wallet-release/splice-parent/${f.id}/${e.parent.fundingTxid}/${e.parent.outputIndex}`
			]);
			expect([...store.loadFinalSpliceWalletOutpoints()]).to.deep.equal([]);
			expect(bindProbe(store, outpoint)).to.equal('binds');
		});

		it('frees a splice built on one a close of its parent undid', () => {
			const { store } = f.devices[0];
			const e = f.evidence(0);
			const [outpoint] = [...store.loadFinalSpliceWalletOutpoints()];
			// The fixture's splice, read as built on an earlier splice of `first`.
			const first = new Transaction();
			first.addInput(Buffer.alloc(32, 9), 0);
			first.addOutput(Buffer.from('6a', 'hex'), 0);
			const scope = store as unknown as {
				assetSpliceScope(id: string): unknown[];
			};
			const read = scope.assetSpliceScope.bind(store);
			sinon.stub(scope, 'assetSpliceScope').callsFake((id: string) => [
				{
					kind: 'exit-proofs',
					evidence: {
						finalDigest: 'e0'.repeat(32),
						parent: { fundingTxid: first.getId(), outputIndex: 0 },
						candidate: e.parent
					}
				},
				...read(id)
			]);
			const release = (closeTxid: string): void =>
				finalBranchReaders(store)!.releaseClosedSpliceInputs(f.id, closeTxid, [
					first.getId() + ':0'
				]);
			release(e.parent.fundingTxid);
			expect(bindProbe(store, outpoint)).to.equal(BOUND);
			release(closeOf(first, 0).getId());
			expect([...store.loadFinalSpliceWalletOutpoints()]).to.deep.equal([]);
			expect(bindProbe(store, outpoint)).to.equal('binds');
		});

		it('keeps the inputs when the close spends the candidate instead', () => {
			const { store, party } = f.devices[0];
			const e = f.evidence(0);
			const [outpoint] = [...store.loadFinalSpliceWalletOutpoints()];
			const manager = managerOf(store, party);
			for (const spend of [
				e.candidate.funding.fundingTxHex,
				e.candidate.remoteCommitment
			])
				report(manager, f.id, Transaction.fromHex(spend), CLOSE_HEIGHT + 20);
			expect(releaseSlots(store)).to.deep.equal([]);
			expect(bindProbe(store, outpoint)).to.equal(BOUND);
		});
	});
});
