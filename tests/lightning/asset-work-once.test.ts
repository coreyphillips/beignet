/**
 * Work on a final wallet's records that is done once: what the rows of its
 * database and its signer open to (kept-texts.ts), the keys that are derived of
 * one secret, the asset journal's records, and the history of an asset channel's
 * rounds, which is carried on from its last head. What is kept is what the whole
 * work gives, and a record that was changed or damaged is refused where it was
 * before.
 *
 * Red on the base: O1, O3, O5 and H2. The rest are guards: O2, O4, O7, H1, H3 and
 * H4 hold there too, and O6 is the bound of what is new.
 */
import { expect } from 'chai';
import fs from 'fs';
import os from 'os';
import path from 'path';
import sinon from 'sinon';
import { isDeepStrictEqual } from 'util';
import * as provider from '../../src/lightning/crypto/provider';
import * as encryption from '../../src/lightning/storage/encryption';
import { encryptValue, hkdfKey } from '../../src/lightning/storage/encryption';
import { wipeSecret } from '../../src/lightning/storage/kept-keys';
import type { IFinalJournalHead } from '../../src/lightning/storage/final-device-journal';
import type { IFinalChannelTypeRecord } from '../../src/lightning/storage/final-channel-type';
import {
	assetEraHistory,
	assetUpdateHistory,
	inFlightAssetUpdates
} from '../../src/lightning/storage/asset-update-history';
import {
	KeptTexts,
	keptTexts,
	openedRow,
	rowDigest
} from '../../src/lightning/storage/kept-texts';
import type { SqliteStorage } from '../../src/lightning/storage/sqlite-storage';
import {
	inside,
	openedAssetStore,
	outcomeOf,
	restoreRows,
	rng,
	rowsOf,
	type IOpenedAssetStore
} from './helpers/final-journal-cache';

/** The signer's private members these cases reach. */
interface ISigner {
	db: import('better-sqlite3').Database;
	lifecycleEntry(slot: string): string | null;
}
const signerOf = (store: SqliteStorage): ISigner =>
	inside(store).openingAuthority as unknown as ISigner;

describe('Work on the records of a final wallet is done once', function () {
	this.timeout(120000);
	let dir: string;
	const closers: (() => void)[] = [];
	const limit = keptTexts.characters;
	beforeEach(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'work-once-'));
	});
	afterEach(() => {
		sinon.restore();
		keptTexts.characters = limit;
		for (const close of closers.splice(0).reverse()) outcomeOf(close);
		fs.rmSync(dir, { recursive: true, force: true });
	});
	function fresh(generation: 5 | 6 = 6, name = 'wallet.db'): IOpenedAssetStore {
		const opened = openedAssetStore(path.join(dir, name), generation);
		closers.push(() => opened.store.close());
		// Nothing here stops in the middle of a write.
		for (const { db } of [inside(opened.store), signerOf(opened.store)])
			db.pragma('synchronous = OFF');
		return opened;
	}
	/** How many rows were opened since the last call. */
	function openings(): () => number {
		const spy = sinon.spy(encryption, 'decryptValue');
		let seen = 0;
		return () => {
			const n = spy.callCount - seen;
			seen = spy.callCount;
			return n;
		};
	}

	describe('what a row opens to', () => {
		it('O1. an opening and a journal that were read are opened no more, and give fresh objects', () => {
			const { store, id } = fresh();
			const journal = inside(store).finalJournal();
			let head: IFinalJournalHead = journal.read('conversion', id);
			for (let n = 0; n < 3; n++)
				head = journal.append('conversion', id, head, { n, deep: { n } });
			const opening = store.loadFinalOpening(id);
			const events = journal.read<{ deep: { n: number } }>('conversion', id);
			const opened = openings();
			expect(store.loadFinalOpening(id)).to.deep.equal(opening);
			const again = journal.read<{ deep: { n: number } }>('conversion', id);
			expect(again).to.deep.equal(events);
			expect(opened()).to.equal(0);
			again.records[0].deep.n = 99;
			expect(journal.read('conversion', id)).to.deep.equal(events);
		});

		it('O2. a row that is changed on the disk is refused at the next read, and read again once it is back', () => {
			const { store, id } = fresh();
			const { db } = inside(store);
			const journal = inside(store).finalJournal();
			journal.append('conversion', id, journal.read('conversion', id), {
				n: 0
			});
			const good = journal.read('conversion', id);
			const [row] = rowsOf(store, id, 'conversion');
			const flipped =
				row.record.slice(0, 40) +
				(row.record[40] === 'A' ? 'B' : 'A') +
				row.record.slice(41);
			const put = db.prepare(
				"UPDATE final_lifecycle_log SET record=? WHERE scope='conversion' AND channel_id=?"
			);
			put.run(flipped, id);
			for (let k = 0; k < 2; k++)
				expect(() => journal.read('conversion', id)).to.throw(
					'Final journal differs from the original device'
				);
			put.run(row.record, id);
			expect(journal.read('conversion', id)).to.deep.equal(good);

			const opening = store.loadFinalOpening(id);
			const cell = (name: string): string =>
				db
					.prepare(
						`SELECT ${name} FROM final_opening_candidates WHERE channel_id=?`
					)
					.pluck()
					.get(id) as string;
			for (const name of ['record_json', 'nonces_json']) {
				const text = cell(name);
				const set = db.prepare(
					`UPDATE final_opening_candidates SET ${name}=? WHERE channel_id=?`
				);
				set.run(text.slice(0, -5) + (text.endsWith('A') ? 'B' : 'A'), id);
				for (let k = 0; k < 2; k++)
					expect(() => store.loadFinalOpening(id), name).to.throw();
				set.run(text, id);
				expect(store.loadFinalOpening(id), name).to.deep.equal(opening);
			}
		});

		it("O3. a record of the signer is opened once; one that is changed, or stands under another record's name, is refused", () => {
			const { store, id } = fresh();
			const journal = inside(store).finalJournal();
			let head: IFinalJournalHead = journal.read('conversion', id);
			for (let n = 0; n < 2; n++)
				head = journal.append('conversion', id, head, { n });
			const signer = signerOf(store);
			const slots = [1, 2].map((n) => `conversion/${id}/${n}`);
			const entries = slots.map((slot) => signer.lifecycleEntry(slot));
			expect(entries).to.deep.equal(
				rowsOf(store, id, 'conversion').map((r) => r.record)
			);
			const opened = openings();
			expect(slots.map((slot) => signer.lifecycleEntry(slot))).to.deep.equal(
				entries
			);
			expect(opened()).to.equal(0);
			const sealed = (slot: string): string =>
				signer.db
					.prepare('SELECT claim FROM claims WHERE slot=?')
					.pluck()
					.get('lifecycle/' + slot) as string;
			const seal = signer.db.prepare('UPDATE claims SET claim=? WHERE slot=?');
			const [one, two] = slots.map(sealed);
			seal.run(two, 'lifecycle/' + slots[0]);
			for (let k = 0; k < 2; k++)
				expect(() => signer.lifecycleEntry(slots[0])).to.throw();
			seal.run(one.slice(0, -5) + 'AAAAA', 'lifecycle/' + slots[0]);
			expect(() => signer.lifecycleEntry(slots[0])).to.throw();
			seal.run(one, 'lifecycle/' + slots[0]);
			expect(signer.lifecycleEntry(slots[0])).to.equal(entries[0]);
		});

		it('O4. a text opens under its own key alone, and its digest is its SHA-256', () => {
			const { store } = fresh();
			const { db } = inside(store);
			const [key, other] = [Buffer.alloc(32, 1), Buffer.alloc(32, 2)];
			const row = encryptValue(key, 'what it says');
			for (let k = 0; k < 2; k++) {
				expect(openedRow(db, key, row)).to.equal('what it says');
				expect(() => openedRow(db, other, row)).to.throw();
				expect(rowDigest(db, row)).to.equal(
					provider.sha256(Buffer.from(row)).toString('hex')
				);
			}
			key.fill(3);
			expect(() => openedRow(db, key, row)).to.throw();
		});

		it('O5. the keys of one secret are derived once, each its own copy, and a secret that is wiped is another one', () => {
			const derive = (secret: Buffer, info: string): Buffer =>
				provider.hkdfSha256(secret, Buffer.alloc(0), Buffer.from(info), 32);
			const secret = Buffer.alloc(32, 7);
			const derived = sinon.spy(provider, 'hkdfSha256');
			const first = hkdfKey(secret, 'one');
			first.fill(0);
			const again = hkdfKey(secret, 'one');
			expect(derived.callCount).to.equal(1);
			derived.restore();
			expect(again.equals(derive(secret, 'one'))).to.equal(true);
			// More of them than are kept: the first one goes, and is derived again.
			for (const info of [...Array(5000).keys(), 0, 4999, 1].map(String))
				expect(
					hkdfKey(secret, info).equals(derive(secret, info)),
					info
				).to.equal(true);
			const once = sinon.spy(provider, 'hkdfSha256');
			hkdfKey(secret, '4999');
			expect(once.callCount).to.equal(0);
			hkdfKey(secret, 'one');
			expect(once.callCount).to.equal(1);
			once.restore();
			secret.fill(8);
			expect(
				hkdfKey(secret, 'one').equals(derive(Buffer.alloc(32, 8), 'one'))
			).to.equal(true);
			const last = sinon.spy(provider, 'hkdfSha256');
			hkdfKey(secret, 'two');
			const wiped = last.returnValues[0];
			last.restore();
			wipeSecret(secret);
			expect(secret.equals(Buffer.alloc(32))).to.equal(true);
			expect(wiped.equals(Buffer.alloc(32))).to.equal(true);
			expect(
				hkdfKey(secret, 'one').equals(derive(Buffer.alloc(32), 'one'))
			).to.equal(true);
		});

		it('O7. a record whose row was taken back inside a transaction that went on is not taken for a row', () => {
			const { store, id } = fresh();
			const { db } = inside(store);
			const journal = inside(store).finalJournal();
			const read = (): number[] =>
				journal.read<{ n: number }>('asset-splice', id).records.map((r) => r.n);
			const add = (n: number): void => {
				journal.append('asset-splice', id, journal.read('asset-splice', id), {
					n
				});
			};
			add(0);
			expect(read()).to.deep.equal([0]);
			db.transaction(() => {
				read();
				expect(() =>
					db.transaction(() => {
						add(1);
						expect(read()).to.deep.equal([0, 1]);
						throw new Error('taken back');
					})()
				).to.throw('taken back');
			})();
			expect(rowsOf(store, id)).to.have.length(1);
			// The signer has the record: the next read gives it, and its row is back.
			expect(read()).to.deep.equal([0, 1]);
			expect(rowsOf(store, id)).to.have.length(2);
		});

		it('O6. no more is kept than the bound, the least recently used goes first, and one larger than the bound is not kept', () => {
			keptTexts.characters = 100;
			const kept = new KeptTexts<number>();
			const text = (c: string): string => c.repeat(20);
			for (const [n, c] of ['a', 'b', 'c', 'd'].entries())
				kept.set(text(c), n, 5);
			expect(kept.get(text('a'))).to.equal(0);
			kept.set(text('e'), 4, 5);
			expect(['a', 'b', 'c', 'd', 'e'].map((c) => kept.get(text(c))))
				.to.deep //
				.equal([0, undefined, 2, 3, 4]);
			// One kept again counts once.
			for (let k = 0; k < 9; k++) kept.set(text('e'), 9, 5);
			expect(['a', 'c', 'd', 'e'].map((c) => kept.get(text(c)))).to.deep.equal([
				0, 2, 3, 9
			]);
			kept.set('f'.repeat(101), 5, 0);
			expect(
				[...'acde']
					.map((c) => kept.get(text(c)))
					.concat(kept.get('f'.repeat(101)))
			).to.deep.equal([undefined, undefined, undefined, undefined, undefined]);
			kept.set(text('g'), 6, 5);
			expect(kept.get(text('g'))).to.equal(6);
		});
	});

	describe('the history of the rounds', () => {
		/** Its channel is not asked at each read: the fixture's opening has no exit, so no read of it is kept. */
		function journaled(): IOpenedAssetStore {
			const opened = fresh();
			const journal = inside(opened.store).finalJournal();
			Object.assign(opened.store, { assetSpliceJournal: () => journal });
			return opened;
		}
		type Event = Record<string, unknown> & { kind: string };
		const hex = (n: number, bytes = 4): string =>
			n.toString(16).padStart(bytes * 2, '0');
		const member = (n: number, bundle: string): Event =>
			({
				fundingTxid: hex(n, 32),
				outputIndex: 0,
				minimumDepth: 1,
				fundingRoot: hex(n, 32),
				fundingProofs: { bundle },
				remoteCommitment: hex(n),
				remoteProofs: hex(n + 1)
			}) as unknown as Event;
		const bundleOf = (n: number): { hash: string; bytes: string } => {
			const bytes = hex(n, 64);
			return {
				bytes,
				hash: provider.sha256(Buffer.from(bytes, 'hex')).toString('hex')
			};
		};
		/** What the peer can publish of a round before it is secured. */
		const exitsOf = (n: number, bundle: string): string =>
			Buffer.from(
				JSON.stringify({
					feerate: 253,
					htlcs: [],
					members: [
						{
							...member(n, bundle),
							funding: {
								fundingTxHex: hex(n, 10),
								fundingOutputIndex: 0,
								localFundingPubkey: '02' + hex(1, 32),
								remoteFundingPubkey: '03' + hex(2, 32),
								localFundingKeyIndex: 1
							},
							remoteRecovery: {
								point: '02' + hex(3, 32),
								localBalanceMsat: '1000',
								remoteBalanceMsat: '2000',
								ownedOutputIndex: null,
								toLocal: null,
								toRemote: null,
								htlcs: []
							}
						}
					]
				})
			).toString('hex');
		/** One round's records, in the order a round writes them. */
		function round(id: string, height: number, n: number): Event[] {
			const at = { id, height: String(height), digest: hex(height, 32) };
			const stage = (name: string, bytes = hex(n)): Event => ({
				kind: 'asset-update-stage',
				...at,
				stage: name,
				bytes
			});
			const bundle = bundleOf(n % 3);
			return [
				stage('intent-v2'),
				stage('offer'),
				{ kind: 'asset-update-bundle', ...bundle },
				stage('peer-exits', exitsOf(n, bundle.hash)),
				stage('local-commits'),
				{
					kind: 'asset-update-secured',
					...at,
					feerate: 253,
					nextLocalId: String(n),
					nextPeerId: '0',
					htlcs: [],
					members: [member(n, bundle.hash)],
					peerCommitments: [hex(n)],
					localCommitments: [hex(n)]
				},
				stage('local-revoke'),
				stage('peer-revoke')
			];
		}
		const record = (
			type: 'asset' | 'plain',
			n: number
		): IFinalChannelTypeRecord =>
			({
				type,
				stateNumber: String(n),
				seed: {
					digest: hex(1000 + n, 32),
					feerate: 253,
					nextLocalId: '1',
					nextPeerId: '2',
					localRevoke: hex(n),
					peerRevoke: hex(n + 1),
					members: [{ ...member(n, ''), fundingProofs: hex(n) }]
				}
			}) as unknown as IFinalChannelTypeRecord;

		/** The store with type records of the case's own, and the same without the journal's tail. */
		function views(store: SqliteStorage): {
			records: IFinalChannelTypeRecord[];
			kept: SqliteStorage;
			whole: SqliteStorage;
		} {
			const records: IFinalChannelTypeRecord[] = [];
			const own = {
				loadFinalChannelTypeRecords: {
					value: () => structuredClone(records)
				}
			};
			return {
				records,
				kept: Object.create(store, own) as SqliteStorage,
				whole: Object.create(store, {
					...own,
					readAssetSpliceJournalAfter: { value: undefined }
				}) as SqliteStorage
			};
		}

		for (const seed of [1, 2, 3, 4])
			it(`H1. what is carried on is what reading every record gives, over a life at random (seed ${seed})`, () => {
				const { store, id } = journaled();
				const next = rng(seed);
				const pick = (n: number): number => Math.floor(next() * n);
				const { records, kept, whole } = views(store);
				const append = (e: Event): void => {
					store.appendAssetSpliceEvent(id, store.readAssetSpliceJournal(id), e);
				};
				let height = 0,
					waiting: Event[] = [],
					errors = 0,
					inFlight = 0;
				const held: [unknown, unknown][] = [];
				/** Chai's own comparison of long maps is slow: it only tells what differs. */
				const equal = (got: unknown, want: unknown, label: string): void => {
					if (!isDeepStrictEqual(got, want))
						expect(got, label).to.deep.equal(want);
				};
				const same = (label: string): void => {
					for (let era = 0; era <= records.length; era++) {
						const got = outcomeOf(() => assetEraHistory(kept, id, era));
						const want = outcomeOf(() => assetEraHistory(whole, id, era));
						equal(got, want, `${label}, era ${era}`);
						if ('error' in got || 'error' in want) {
							errors++;
							continue;
						}
						expect(got.value.latest).to.equal(
							[...got.value.states.values()].at(-1)
						);
						const signed = inFlightAssetUpdates(got.value);
						equal(
							signed,
							inFlightAssetUpdates(want.value),
							`${label}, in flight in era ${era}`
						);
						inFlight += signed.size;
						if (!pick(8)) held.push([got.value, structuredClone(got.value)]);
					}
				};
				for (let step = 0; step < 90; step++) {
					const act = pick(12);
					let label = `step ${step}, act ${act}`;
					if (act < 6) {
						if (!waiting.length) waiting = round(id, ++height, step);
						for (let k = 1 + pick(7); k && waiting.length; k--)
							append(waiting.shift()!);
					} else if (act === 6)
						append({ kind: 'asset-update-outbox', bytes: hex(step) });
					else if (act === 7 && !waiting.length && records.length < 4) {
						records.push(record(pick(2) ? 'asset' : 'plain', height));
						label += ', ' + records.at(-1)!.type;
					} else if (act === 8) {
						// A row is changed under the history, read, and put back.
						const rows = rowsOf(store, id);
						if (!rows.length) continue;
						const at = pick(rows.length);
						inside(store)
							.db.prepare(
								"UPDATE final_lifecycle_log SET record=? WHERE scope='asset-splice' AND channel_id=? AND sequence=?"
							)
							.run(rows[pick(rows.length)].record + 'A', id, at + 1);
						same(label + ', changed');
						restoreRows(store, id, rows);
					} else if (act === 9) {
						// The newest rows are lost, and filled up from the signer.
						inside(store)
							.db.prepare(
								"DELETE FROM final_lifecycle_log WHERE scope='asset-splice' AND channel_id=? AND sequence>?"
							)
							.run(id, Math.max(0, rowsOf(store, id).length - pick(5)));
					} else if (act === 10 && records.length && pick(2)) {
						// Another seed under the same height.
						const last = records.length - 1;
						(records[last].seed as { feerate: number }).feerate++;
					} else assetUpdateHistory(kept, id);
					same(label);
				}
				expect(height).to.be.greaterThan(4);
				expect(errors).to.be.greaterThan(0);
				expect(inFlight).to.be.greaterThan(0);
				for (const [history, then] of held)
					equal(history, then, 'a history of before');
			});

		it('H2. the same head gives the same history, a record of no round too, and a round that follows leaves it as it was', () => {
			const { store, id } = journaled();
			const append = (e: Event): void => {
				store.appendAssetSpliceEvent(id, store.readAssetSpliceJournal(id), e);
			};
			for (const e of round(id, 1, 1)) append(e);
			const one = assetUpdateHistory(store, id);
			expect(assetUpdateHistory(store, id)).to.equal(one);
			append({ kind: 'asset-update-outbox', bytes: '00' });
			expect(assetUpdateHistory(store, id)).to.equal(one);
			for (const e of round(id, 2, 2)) append(e);
			const two = assetUpdateHistory(store, id);
			expect([...one.states.keys()]).to.deep.equal([1n]);
			expect([...two.states.keys()]).to.deep.equal([1n, 2n]);
			expect(two.states.get(1n)).to.equal(one.states.get(1n));
			expect(two.latest!.height).to.equal('2');
			expect(() => {
				(two.latest as { feerate: number }).feerate = 1;
			}).to.throw(TypeError);
			expect(() => {
				two.latest!.members[0].outputIndex = 1;
			}).to.throw(TypeError);
			expect(inFlightAssetUpdates(two)).to.equal(inFlightAssetUpdates(two));
		});

		it('H4. a journal that does not go on from the head that was read is read from its start', () => {
			const [first, other] = [journaled(), fresh(6, 'other.db')];
			const fill = ({ store, id }: IOpenedAssetStore, rounds: number[]): void =>
				rounds.forEach((n, k) => {
					for (const e of round(first.id, k + 1, n))
						store.appendAssetSpliceEvent(
							id,
							store.readAssetSpliceJournal(id),
							e
						);
				});
			fill(first, [1, 2]);
			fill(other, [3]);
			let now = first;
			const store = Object.create(first.store, {
				readAssetSpliceJournalAfter: {
					value: (_: string, head?: IFinalJournalHead) =>
						now.store.readAssetSpliceJournalAfter(now.id, head)
				}
			}) as SqliteStorage;
			const nonces = (): (string | undefined)[] =>
				[...assetUpdateHistory(store, first.id).states.values()].map(
					(s) => s.nextLocalId
				);
			expect(nonces()).to.deep.equal(['1', '2']);
			now = other;
			expect(nonces()).to.deep.equal(['3']);
		});

		it('H3. a round that is refused is refused at every read, and the rounds before it stay', () => {
			const { store, id } = journaled();
			const append = (e: Event): void => {
				store.appendAssetSpliceEvent(id, store.readAssetSpliceJournal(id), e);
			};
			const [first, second] = [round(id, 1, 1), round(id, 2, 2)];
			for (const e of first) append(e);
			const one = assetUpdateHistory(store, id);
			append({ ...second[0], bytes: 'not hex' });
			for (let k = 0; k < 3; k++)
				expect(() => assetUpdateHistory(store, id)).to.throw(
					'Invalid asset update signing stage'
				);
			expect([...one.stages.keys()].every((k) => k.startsWith('1/'))).to.equal(
				true
			);
		});
	});
});
