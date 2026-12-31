/**
 * What the signer lets go when a funding can never confirm: the wallet's own
 * coin, so that it can pay for another funding. The nonces, the witnesses and
 * the exits of the dead funding stay bound to it, and it is never signed a
 * second time with anything else.
 */
import { expect } from 'chai';
import type Database from 'better-sqlite3';
import fs from 'fs';
import os from 'os';
import path from 'path';
import sinon from 'sinon';
import { payments, Transaction } from 'bitcoinjs-lib';
import { MessageType } from '../../src/lightning/message/types';
import {
	finalBranchReaders,
	type IFinalBranchReaders
} from '../../src/lightning/storage/final-branch-readers';
import type { FinalFundingWitnessSigner } from '../../src/lightning/storage/final-opening-funding';
import { SqliteStorage } from '../../src/lightning/storage/sqlite-storage';
import { setupAssetSpliceProofs } from './helpers/asset-splice-proof-release';
import {
	bindProbe,
	deviceOf,
	releaseSlots,
	TRANSCRIPT_CHANGED
} from './helpers/conversion-input-release';
import { otherOpeningView } from './helpers/final-opening-commitment';
import {
	alice,
	bob,
	boundParticipant,
	signingFixture
} from './helpers/final-opening-signing';
import {
	fundReadyPair,
	generateSide,
	walletSigner,
	type Side
} from './helpers/final-update-pair';

const BOUND = 'throws: ' + TRANSCRIPT_CHANGED;
const refuses = (): never => {
	throw new Error('wallet is locked');
};
const signs = walletSigner(alice.keys.fundingPrivkey, 0, []);

/** Every row of the device's journal, by slot. */
const journal = (store: SqliteStorage): Map<string, string> => {
	const { db } = deviceOf(store) as unknown as { db: Database.Database };
	const rows = db.prepare('SELECT slot, claim FROM claims').all() as {
		slot: string;
		claim: string;
	}[];
	return new Map(rows.map(({ slot, claim }) => [slot, claim]));
};
/** The slots that are new or whose row is another one. */
const changed = (
	before: ReadonlyMap<string, string>,
	after: ReadonlyMap<string, string>
): string[] => {
	for (const slot of before.keys())
		expect(after.has(slot), 'no row goes: ' + slot).to.equal(true);
	return [...after.keys()]
		.filter((slot) => before.get(slot) !== after.get(slot))
		.sort();
};
const readers = (store: SqliteStorage): IFinalBranchReaders => {
	const found = finalBranchReaders(store)!;
	expect(found.noteFundingLost, 'not implemented: noteFundingLost').to.be.a(
		'function'
	);
	return found;
};

describe('What the signer lets go when a funding can never confirm', function () {
	this.timeout(60_000);
	let dir: string;
	let a: SqliteStorage;
	let b: SqliteStorage;
	beforeEach((): void => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'final-lost-signer-'));
	});
	afterEach((): void => {
		sinon.restore();
		a.close();
		b.close();
		fs.rmSync(dir, { recursive: true, force: true });
	});

	describe('of an opening', () => {
		interface IOpening {
			id: string;
			txid: string;
			/** Alice's commitment signature, asked for again. */
			share(): Buffer;
		}
		let coin: Transaction;
		const outpoint = (): string => coin.getId() + ':0';
		const reopen = (): void => {
			a.close();
			a = SqliteStorage.openFinalWallet(path.join(dir, 'a'), alice.binding);
		};
		const held = (): string[] =>
			readers(a)
				.fundableOpenings()
				.map(({ channelId }) => channelId);

		/** Alice's opening that `coin` pays for, with both commitments and no witness of hers. */
		const opening = (left: Side, right: Side): IOpening => {
			const { candidate, funding, id, terms } = signingFixture(
				false,
				left,
				right
			);
			const peers = Transaction.fromHex(candidate.inputs[1].prevTxHex);
			peers.outs[0].script = payments.p2wpkh({
				pubkey: right.keys.channelBasepoints.fundingPubkey
			}).output!;
			for (const [i, from] of [coin, peers].entries()) {
				candidate.inputs[i].prevTxHex = from.toHex();
				funding.ins[i].hash = from.getHash();
			}
			candidate.fundingTxHex = funding.toHex();
			const other = otherOpeningView(candidate, terms);
			a.allocateFinalChannelKeyIndex(left.index);
			b.allocateFinalChannelKeyIndex(right.index);
			a.rememberFinalOpeningSession(
				candidate,
				right.binding.nodeId,
				terms,
				left.index
			);
			b.rememberFinalOpeningSession(
				other.candidate,
				left.binding.nodeId,
				other.terms,
				right.index
			);
			const nonces = [
				a.finalOpeningTxComplete(id, left.keys.fundingPrivkey),
				b.finalOpeningTxComplete(id, right.keys.fundingPrivkey)
			];
			a.rememberFinalPeerTxComplete(id, nonces[1]);
			b.rememberFinalPeerTxComplete(id, nonces[0]);
			const share = (): Buffer =>
				a.signFinalPeerCommitment(id, terms, left.root, left.index);
			share();
			a.acceptFinalPeerCommitment(
				id,
				terms,
				left.root,
				left.index,
				b.signFinalPeerCommitment(id, other.terms, right.root, right.index)
			);
			return { id, txid: funding.getId(), share };
		};
		const next = (): IOpening =>
			opening(
				boundParticipant(alice.root, alice.index + 1, alice.binding),
				boundParticipant(bob.root, bob.index + 1, bob.binding)
			);

		beforeEach((): void => {
			a = SqliteStorage.createFinalWallet(path.join(dir, 'a'), alice.binding);
			b = SqliteStorage.createFinalWallet(path.join(dir, 'b'), bob.binding);
			coin = Transaction.fromHex(
				signingFixture().candidate.inputs[0].prevTxHex
			);
			coin.outs[0].script = payments.p2wpkh({
				pubkey: alice.keys.channelBasepoints.fundingPubkey
			}).output!;
		});

		it('is the coin alone, which then pays for another one', () => {
			const dead = opening(alice, bob);
			const packet = a.finalOpeningTxSignatures(dead.id, signs);
			const share = dead.share();
			const second = next();
			expect(() => a.finalOpeningTxSignatures(second.id, signs)).to.throw(
				TRANSCRIPT_CHANGED
			);
			const before = journal(a);
			const record = a.loadFinalOpening(dead.id);

			expect(readers(a).noteFundingLost(dead.id, dead.txid, true)).to.equal(
				true
			);
			const after = journal(a);
			expect(changed(before, after)).to.deep.equal([
				'wallet-input/' + outpoint(),
				'wallet-release/opening-spent/' + dead.id
			]);
			expect(held()).to.deep.equal([second.id]);

			// The dead funding is what it was, byte for byte, and nothing asks the
			// wallet for it again.
			expect(a.finalOpeningTxSignatures(dead.id, refuses)).to.deep.equal(
				packet
			);
			expect(dead.share()).to.deep.equal(share);
			expect(a.loadFinalOpening(dead.id)).to.deep.equal(record);
			expect(journal(a)).to.deep.equal(after);
			// Nothing else can be signed where it was.
			const device = deviceOf(a);
			const others = [...before.keys()].filter(
				(slot) => !slot.startsWith('wallet-')
			);
			expect(others).to.include('funding-witness/fundingLocal/' + dead.id);
			for (const slot of others)
				expect(() => device.claim(slot, 'ab'.repeat(32)), slot).to.throw();

			const signed = a.finalOpeningTxSignatures(second.id, signs);
			expect(signed).to.be.instanceOf(Buffer);
			expect(signed).to.not.deep.equal(packet);
		});

		it('is let go once: the next funding keeps it, also after a start', () => {
			const dead = opening(alice, bob);
			a.finalOpeningTxSignatures(dead.id, signs);
			readers(a).noteFundingLost(dead.id, dead.txid, true);
			const second = next();
			a.finalOpeningTxSignatures(second.id, signs);
			reopen();
			expect(held(), 'until the chain is read').to.have.members([
				dead.id,
				second.id
			]);
			const before = journal(a);
			expect(readers(a).noteFundingLost(dead.id, dead.txid, true)).to.equal(
				true
			);
			expect(readers(a).noteFundingLost(dead.id, dead.txid, true)).to.equal(
				false
			);
			expect(changed(before, journal(a))).to.deep.equal([]);
			expect(bindProbe(a, outpoint())).to.equal(BOUND);
			expect(held()).to.deep.equal([second.id]);
			// The other spend is gone: this one holds the coin as well again.
			expect(readers(a).noteFundingLost(dead.id, dead.txid, false)).to.equal(
				true
			);
			expect(held()).to.have.members([dead.id, second.id]);
			expect(changed(before, journal(a))).to.deep.equal([]);
		});

		it('waits for the witness that can still be asked for', () => {
			const dead = opening(alice, bob);
			expect(() => a.finalOpeningTxSignatures(dead.id, refuses)).to.throw(
				'wallet is locked'
			);
			const { noteFundingLost } = readers(a);
			expect(noteFundingLost(dead.id, dead.txid, true)).to.equal(true);
			expect(releaseSlots(a)).to.deep.equal([]);
			expect(bindProbe(a, outpoint())).to.equal(BOUND);
			a.finalOpeningTxSignatures(dead.id, signs);
			expect(noteFundingLost(dead.id, dead.txid, true)).to.equal(false);
			expect(bindProbe(a, outpoint())).to.equal('binds');
		});

		it('stays held where the device does not let it go', () => {
			const dead = opening(alice, bob);
			a.finalOpeningTxSignatures(dead.id, signs);
			const { lostFundings, noteFundingLost } = readers(a);
			sinon
				.stub(deviceOf(a), 'releaseFundingInputs')
				.throws(new Error('device cut off'));
			expect(() => noteFundingLost(dead.id, dead.txid, true)).to.throw(
				'device cut off'
			);
			expect([...lostFundings(dead.id)]).to.deep.equal([]);
			expect(held()).to.deep.equal([dead.id]);
			sinon.restore();
			expect(noteFundingLost(dead.id, dead.txid, true)).to.equal(true);
			expect(held()).to.deep.equal([]);
			expect(bindProbe(a, outpoint())).to.equal('binds');
		});

		it('is nothing for an opening that ended, or another transaction', () => {
			const { id, txid } = opening(alice, bob);
			const { fundingInputs, noteFundingLost } = readers(a);
			expect(fundingInputs(id, 'ab'.repeat(32))).to.equal(undefined);
			expect(noteFundingLost(id, 'ab'.repeat(32), true)).to.equal(false);
			expect(a.abandonFinalOpening(id)).to.equal(true);
			expect(noteFundingLost(id, txid, true)).to.equal(false);
		});
	});

	describe('of a splice', () => {
		it('is each coin of a plain one, and the parent is not closed', () => {
			const [left, right] = [generateSide(), generateSide()];
			a = SqliteStorage.createFinalWallet(path.join(dir, 'a'), left.binding);
			b = SqliteStorage.createFinalWallet(path.join(dir, 'b'), right.binding);
			const id = fundReadyPair(a, b, left, right);
			const { output } = payments.p2wpkh({
				pubkey: left.keys.channelBasepoints.fundingPubkey
			});
			const coins = [55, 56].map((tag) => {
				const tx = new Transaction();
				tx.addInput(Buffer.alloc(32, tag), 1);
				tx.addOutput(output!, 17_000);
				return tx;
			});
			const outpoints = coins.map((tx) => tx.getId() + ':0');
			const sessions = [
				a.finalSpliceSession(id, left.root),
				b.finalSpliceSession(id, right.root)
			];
			sessions[0].begin(true, {
				localDelta: '10000',
				feeBudget: '1000',
				feerate: 253,
				locktime: 0,
				inputs: coins.map((tx) => ({
					prevTxHex: tx.toHex(),
					vout: 0,
					sequence: 0xfffffffd
				})),
				outputs: [{ value: '23000', script: output!.toString('hex') }]
			});
			sessions[1].begin(false, {
				localDelta: '0',
				feeBudget: '0',
				feerate: 1,
				locktime: 0,
				inputs: [],
				outputs: []
			});
			const both: FinalFundingWitnessSigner = (tx, indices, prevouts) =>
				indices.flatMap((n) =>
					walletSigner(left.keys.fundingPrivkey, n, [])(tx, [n], prevouts)
				);
			for (let sent = false, round = 0; !sent; round++) {
				expect(round).to.be.lessThan(40);
				for (const i of [0, 1]) {
					let step = sessions[i].next();
					if (step?.verify) step = sessions[i].next(i ? () => [] : both);
					if (!step?.wire) continue;
					sessions[1 - i].receive(step.wire);
					sent ||= !i && step.wire.type === MessageType.TX_SIGNATURES;
				}
			}
			const attempts = a.loadFinalSpliceAttempts(id);
			const { candidate, intent } = attempts[0];
			const { fundingTxHex } = candidate!.funding;
			const txid = Transaction.fromHex(fundingTxHex).getId();
			const own = (): string[] => [...a.loadFinalSpliceWalletOutpoints()];
			expect(own()).to.have.members(outpoints);
			const before = journal(a);
			const { fundingInputs, noteFundingLost } = readers(a);
			const parent = Transaction.fromHex(intent.parent.fundingTxHex).getId();
			expect(fundingInputs(id, txid)).to.deep.include({
				parent: parent + ':' + intent.parent.fundingOutputIndex,
				signed: true
			});
			expect(noteFundingLost(id, txid, true)).to.equal(true);
			expect(changed(before, journal(a))).to.have.members([
				...outpoints.map((o) => 'wallet-input/' + o),
				`wallet-release/splice-spent/${id}/${txid}`
			]);
			expect(own()).to.deep.equal([]);
			for (const o of outpoints) expect(bindProbe(a, o)).to.equal('binds');
			expect(a.loadFinalSpliceAttempts(id)).to.deep.equal(attempts);
			expect(noteFundingLost(id, txid, false)).to.equal(true);
			expect(own()).to.have.members(outpoints);
		});

		it('is the coin of one with assets', () => {
			const f = setupAssetSpliceProofs(dir);
			[a, b] = f.devices.map(({ store }) => store);
			f.fundOpening();
			f.retain(0);
			f.sign(0, f.context(0));
			const { candidate } = f.evidence(0);
			const own = (): string[] => [...a.loadFinalSpliceWalletOutpoints()];
			const [outpoint] = own();
			expect(outpoint).to.be.a('string');
			const before = journal(a);
			const { noteFundingLost } = readers(a);
			expect(noteFundingLost(f.id, candidate.fundingTxid, true)).to.equal(true);
			expect(own()).to.deep.equal([]);
			expect(changed(before, journal(a))).to.have.members([
				'wallet-input/' + outpoint,
				`wallet-release/splice-spent/${f.id}/${candidate.fundingTxid}`
			]);
			expect(bindProbe(a, outpoint)).to.equal('binds');
			expect(noteFundingLost(f.id, candidate.fundingTxid, false)).to.equal(
				true
			);
			expect(own()).to.deep.equal([outpoint]);
		});
	});
});
