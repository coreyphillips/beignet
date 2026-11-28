/**
 * The verified opening memo of `SqliteStorage.readFinalOpening` (#2151, the
 * conversion test speed-up). A generation 6 plain opening with its session and
 * signing record reuses its last full check while both stored rows, the
 * locator and the live key index are unchanged. Every read still decrypts and
 * decodes both rows, and anything else is checked again in full.
 */
import { expect } from 'chai';
import type Database from 'better-sqlite3';
import sinon from 'sinon';
import { Transaction } from 'bitcoinjs-lib';
import { encryptValue } from '../../src/lightning/storage/encryption';
import type { IFinalOpeningNonces } from '../../src/lightning/storage/final-opening-nonces';
import * as signing from '../../src/lightning/storage/final-opening-signing';
import type { SqliteStorage } from '../../src/lightning/storage/sqlite-storage';
import { plainTypePair, scratch } from './helpers/channel-type-pairs';

interface IRawStore {
	db: Database.Database;
	finalOpeningRecord(id: string): {
		nonceKey: Buffer;
		nonces: IFinalOpeningNonces;
	};
	_enc(value: string): string;
}
const raw = (store: SqliteStorage): IRawStore => store as unknown as IRawStore;

function writeNonces(store: SqliteStorage, id: string, cell: string): void {
	raw(store)
		.db.prepare(
			'UPDATE final_opening_candidates SET nonces_json=? WHERE channel_id=?'
		)
		.run(cell, id);
}
function nonceCell(store: SqliteStorage, id: string): string {
	return (
		raw(store)
			.db.prepare(
				'SELECT nonces_json FROM final_opening_candidates WHERE channel_id=?'
			)
			.get(id) as { nonces_json: string }
	).nonces_json;
}
function indexCell(store: SqliteStorage, id: string): number | string {
	return (
		raw(store)
			.db.prepare(
				'SELECT channel_index FROM channel_key_indices WHERE channel_id=?'
			)
			.get(id) as { channel_index: number | string }
	).channel_index;
}
function writeIndex(
	store: SqliteStorage,
	id: string,
	cell: number | string
): void {
	raw(store)
		.db.prepare(
			'UPDATE channel_key_indices SET channel_index=? WHERE channel_id=?'
		)
		.run(cell, id);
}

/** The same stored signing record with one byte of the exit's signature flipped, encrypted as the store does. */
function invalidSigning(
	store: SqliteStorage,
	id: string
): {
	cell: string;
	nonces: IFinalOpeningNonces;
} {
	const { nonceKey, nonces } = raw(store).finalOpeningRecord(id);
	const exit = Transaction.fromHex(nonces.signing!.exit!);
	const signature = Buffer.from(exit.ins[0].witness[0]);
	signature[signature.length - 1] ^= 1;
	exit.setWitness(0, [signature]);
	nonces.signing!.exit = exit.toHex();
	return { cell: encryptValue(nonceKey, JSON.stringify(nonces)), nonces };
}

describe('A verified opening read is reused only for the same rows and key index (#2151, the conversion test speed-up)', function () {
	this.timeout(60000);
	const s = scratch('opening-memo-');
	afterEach(() => {
		sinon.restore();
		s.release();
	});

	it('reuses the full check of a generation 6 plain opening while its rows and key index are unchanged', () => {
		const p = plainTypePair(s, 0, 6);
		const verify = sinon.spy(signing, 'verifyOpeningSigning');
		const store = p.restart(0);
		expect(store.loadFinalOpening(p.id), 'first read').to.not.equal(null);
		expect(verify.callCount, 'full checks since the store opened').to.equal(1);
		verify.resetHistory();
		const again = store.loadFinalOpening(p.id);
		expect(again, 'second read').to.not.equal(null);
		expect(verify.callCount, 'full checks on the second read').to.equal(0);
		expect(store.loadFinalOpening(p.id), 'a fresh object').to.not.equal(again);
	});

	it('checks a generation 2 plain opening in full on every read', () => {
		const p = plainTypePair(s, 0, 2);
		const store = p.restart(0);
		const verify = sinon.spy(signing, 'verifyOpeningSigning');
		expect(store.loadFinalOpening(p.id), 'first read').to.not.equal(null);
		verify.resetHistory();
		expect(store.loadFinalOpening(p.id), 'second read').to.not.equal(null);
		expect(verify.callCount, 'full checks on the second read').to.equal(1);
	});

	it('refuses a correctly encrypted row with invalid signing data after a warm read, on every read', () => {
		const p = plainTypePair(s, 0, 6);
		const store = p.stores[0];
		const candidate = store.loadFinalOpening(p.id)!;
		const original = nonceCell(store, p.id);
		const { cell, nonces } = invalidSigning(store, p.id);
		const index = store.loadChannelKeyIndex(p.id);
		expect(
			() => signing.verifyOpeningSigning(candidate, nonces, index),
			'the cold check'
		).to.throw('Invalid opening commitment funding signature');
		writeNonces(store, p.id, cell);
		for (const read of ['first', 'second'])
			expect(() => store.loadFinalOpening(p.id), read + ' read').to.throw(
				'Invalid opening commitment funding signature'
			);
		writeNonces(store, p.id, original);
		expect(store.loadFinalOpening(p.id), 'the original row').to.deep.equal(
			candidate
		);
	});

	it('refuses a changed live key index after a warm read, on every read', () => {
		const p = plainTypePair(s, 0, 6);
		const store = p.stores[0];
		const candidate = store.loadFinalOpening(p.id)!;
		const original = indexCell(store, p.id);
		const index = store.loadChannelKeyIndex(p.id)!;
		writeIndex(
			store,
			p.id,
			typeof original === 'number'
				? index + 1
				: raw(store)._enc(String(index + 1))
		);
		expect(store.loadChannelKeyIndex(p.id), 'the live index').to.equal(
			index + 1
		);
		for (const read of ['first', 'second'])
			expect(() => store.loadFinalOpening(p.id), read + ' read').to.throw(
				'Invalid stored opening session'
			);
		writeIndex(store, p.id, original);
		expect(store.loadFinalOpening(p.id), 'the original index').to.deep.equal(
			candidate
		);
	});
});
