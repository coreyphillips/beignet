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
import { MessageType } from '../../src/lightning/message/types';
import { SqliteStorage } from '../../src/lightning/storage/sqlite-storage';
import { setupAssetSpliceProofs } from './helpers/asset-splice-proof-release';
import {
	bindProbe,
	deviceOf,
	releaseSlots,
	TRANSCRIPT_CHANGED
} from './helpers/conversion-input-release';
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
	tip: number
): void {
	manager.handleNewBlock(tip);
	manager.handleFundingSpent(
		Buffer.from(id, 'hex'),
		spend,
		CLOSE_HEIGHT,
		Buffer.alloc(0)
	);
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
			coin = new Transaction();
			coin.addInput(Buffer.alloc(32, 55), 1);
			coin.addOutput(
				payments.p2wpkh({
					pubkey: alice.keys.channelBasepoints.fundingPubkey
				}).output!,
				17000
			);
		});
		afterEach(() => {
			a.close();
			b.close();
		});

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
			spliceIn('signs');
			session().next();
			const child = Transaction.fromHex(
				a.loadFinalSpliceAttempts(id)[0].funded!
			).getId();
			const theirs = b.finalSpliceSession(id, bob.root);
			theirs.next();
			theirs.receive(session().lock(child)!);
			session().receive(theirs.lock(child)!);
			expect(session().next(undefined, child)?.adopted).to.equal(child);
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
