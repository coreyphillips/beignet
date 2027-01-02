/**
 * The intents of an asset channel's rounds and of its outbox are decoded once,
 * and not at every look at its payments. What the node reads of them is what
 * decoding each of them anew gives, over a life at random, whatever those who
 * got it did with it.
 *
 * Red on the base: I2. The rest are guards: I1, I3 and I5 hold there too, and I4
 * is the rule of what is new.
 */
import { expect } from 'chai';
import sinon from 'sinon';
import { isDeepStrictEqual } from 'util';
import * as intents from '../../src/lightning/channel/asset-splice-update-intent';
import type { AssetUpdateChange } from '../../src/lightning/channel/asset-splice-update-provider';
import { assetPaymentInFlight } from '../../src/lightning/storage/asset-update-history';
import {
	assetUpdateChannelView,
	assetUpdateDeliveries,
	assetUpdateOfferedEnd,
	assetUpdateOutbox,
	assetUpdateReceivedHtlc
} from '../../src/lightning/storage/asset-update-outbox';
import { settledRounds } from '../../src/lightning/storage/asset-update-settled';
import { SqliteStorage } from '../../src/lightning/storage/sqlite-storage';
import {
	fail,
	fee,
	fulfil,
	hashOf,
	preimageOf,
	recordOf,
	v1Add,
	v2Add,
	withPaymentsSwitch
} from './helpers/asset-payments-round';
import {
	outboxWorld,
	type IOutboxWorld
} from './helpers/asset-payments-outbox';
import {
	inside,
	restoreRows,
	rng,
	rowsOf
} from './helpers/final-journal-cache';

const IDS = Array.from({ length: 9 }, (_, n) => BigInt(n));
/** The payment of HTLC `id` that side `from` offers. */
const paymentOf = (from: number, id: bigint): number =>
	100 * (from + 1) + Number(id);

/** All that the node reads of the channel's payments: what is its own to change, and the rest. */
function read(
	w: IOutboxWorld,
	i: number,
	store = w.store(i)
): { own: unknown; rest: unknown } {
	const { ownResolutions, adds, resolutions, ...outbox } = assetUpdateOutbox(
		store,
		w.id
	);
	const { payments, outcomes } = assetUpdateDeliveries(store, w.id);
	return {
		own: {
			adds,
			resolutions,
			resolved: IDS.map((n) => ownResolutions.get('peer/' + n)),
			payments,
			outcomes,
			view: assetUpdateChannelView(store, w.id),
			received: IDS.map((n) => assetUpdateReceivedHtlc(store, w.id, n)),
			ends: IDS.map((n) =>
				assetUpdateOfferedEnd(store, w.id, n, hashOf(paymentOf(i, n)))
			)
		},
		rest: [
			outbox,
			IDS.map((n) => ownResolutions.has('peer/' + n)),
			assetPaymentInFlight(store, w.id)
		]
	};
}
/** The same store, whose every read of the journal gives other records, so that all is decoded anew. */
const anew = (store: SqliteStorage): SqliteStorage =>
	Object.create(store, {
		readAssetSpliceJournalAfter: { value: undefined },
		readAssetSpliceJournal: {
			value: (id: string) => structuredClone(store.readAssetSpliceJournal(id))
		}
	}) as SqliteStorage;
/** What somebody who got it can do to it. */
function spoil(value: unknown): void {
	if (Buffer.isBuffer(value)) value.fill(0xee);
	else if (value && typeof value === 'object')
		for (const [key, v] of Object.entries(value))
			if (v && typeof v === 'object') spoil(v);
			else (value as Record<string, unknown>)[key] = undefined;
}

describe('The intents of an asset channel are decoded once', function () {
	this.timeout(200000);
	let w: IOutboxWorld;
	const set = { ...settledRounds };
	beforeEach(async () => {
		await withPaymentsSwitch(async () => {
			w = await outboxWorld({ payments: [true, true], outcomes: true });
		});
	});
	afterEach(() => {
		sinon.restore();
		Object.assign(settledRounds, set);
		w.close();
	});
	const add = (from: number, record?: Buffer): boolean => {
		const id = w.nextId(from);
		return w.admit(
			from,
			v2Add(id, paymentOf(from, id), record, { amountMsat: 1_000_000n }),
			id
		).ok;
	};

	for (const seed of [1, 2])
		it(`I1. what is read of the payments is what decoding each intent anew gives, over a life at random (seed ${seed})`, () =>
			withPaymentsSwitch(async () => {
				const next = rng(seed);
				const pick = (n: number): number => Math.floor(next() * n);
				settledRounds.from = 1;
				const seen = new Set<string>();
				const same = (label: string): void => {
					for (const i of [0, 1]) {
						const got = read(w, i),
							want = read(w, i, anew(w.store(i)));
						if (!isDeepStrictEqual(got, want))
							expect(got, `${label}, side ${i}`).to.deep.equal(want);
						for (const [name, v] of Object.entries(got.own as object))
							if (Array.isArray(v) ? v.some((x) => x) : v) seen.add(name);
						spoil(got.own);
					}
				};
				for (let step = 0; step < 30; step++) {
					const i = pick(2),
						act = pick(11);
					const label = `step ${step}, act ${act}`;
					// Changes wait while the peer is away, and deliveries while nobody takes them.
					if (w.away.splice(0, 2, false, false).includes(true))
						await w.reconnect();
					for (const k of [0, 1]) {
						w.away[k] = !pick(6);
						w.roundsDown[k] = !pick(3);
						w.outcomesDown[k] = !pick(3);
					}
					if (act < 4 && w.nextId(i) < 8n)
						add(i, pick(2) ? recordOf(step) : undefined);
					else if (act < 8) {
						// This side ends one of the peer's.
						const held = assetUpdateChannelView(w.store(i), w.id).htlcs.filter(
							(h) => h.offeredBy === 'peer'
						);
						if (!held.length) continue;
						const { id } = held[pick(held.length)];
						w.admit(
							i,
							pick(3)
								? fulfil(id, paymentOf(1 - i, id))
								: fail(id, Buffer.alloc(pick(2) ? 34 : 292, step))
						);
					} else if (act === 8) {
						// The newest rows are lost, and come back from the signer.
						inside(w.store(i))
							.db.prepare(
								"DELETE FROM final_lifecycle_log WHERE scope='asset-splice' AND channel_id=? AND sequence>?"
							)
							.run(w.id, rowsOf(w.store(i), w.id).length - 1 - pick(9));
					} else if (act === 9) {
						// A record is taken back with its transaction, after a read of it.
						const { db } = inside(w.store(i));
						const journal = inside(w.store(i)).finalJournal();
						const bytes = intents
							.encodeAssetUpdateIntent(w.id, i === 0, [fee(300 + step)])
							.toString('hex');
						expect(() =>
							db.transaction(() => {
								journal.append(
									'asset-splice',
									w.id,
									journal.read('asset-splice', w.id),
									{ kind: 'asset-update-outbox', bytes }
								);
								read(w, i);
								throw new Error('taken back');
							})()
						).to.throw('taken back');
					} else {
						// A row that is changed is refused, and read again once it is back.
						const rows = rowsOf(w.store(i), w.id);
						const at = pick(rows.length);
						inside(w.store(i))
							.db.prepare(
								"UPDATE final_lifecycle_log SET record=? WHERE scope='asset-splice' AND channel_id=? AND sequence=?"
							)
							.run(rows[at].record + 'A', w.id, at + 1);
						expect(() => read(w, i), label).to.throw();
						restoreRows(w.store(i), w.id, rows);
					}
					same(label + ', before the round');
					for (const k of [0, 1]) w.deliver(k);
					await w.drain();
					same(label);
				}
				expect([...seen].sort()).to.deep.equal(
					Object.keys(read(w, 0).own as object).sort()
				);
				expect(
					[0, 1].some((i) =>
						w.journal(i).some((r) => r.kind === 'asset-update-settled')
					)
				).to.equal(true);
			}));

	it('I2. a look at the payments of earlier rounds decodes none of their intents again', () =>
		withPaymentsSwitch(async () => {
			for (let n = 0; n < 2; n++)
				for (const i of [0, 1]) {
					expect(add(i, recordOf(n))).to.equal(true);
					await w.drain();
					w.admit(1 - i, fulfil(BigInt(n), paymentOf(i, BigInt(n))));
					await w.drain();
				}
			for (const i of [0, 1]) {
				const first = read(w, i);
				const parse = sinon.spy(JSON, 'parse');
				const decoded = (): number =>
					(parse.args as unknown[][]).filter(([text]) =>
						/^\[[12],"/.test(String(text).slice(0, 4))
					).length;
				expect(read(w, i)).to.deep.equal(first);
				expect(decoded(), `side ${i}`).to.equal(0);
				parse.restore();
			}
		}));

	it('I3. an intent that is refused is refused at every read', () => {
		w.append(0, { kind: 'asset-update-outbox', bytes: 'ab' });
		for (let k = 0; k < 3; k++)
			expect(() => assetUpdateOutbox(w.store(0), w.id)).to.throw();
	});

	it('I5. the rounds of a channel without the payments pair, whose intents are of version 1, are read too', async () => {
		w.close();
		w = await outboxWorld({ payments: [false, false] });
		w.enabled[0] = w.enabled[1] = false;
		expect(await w.start(0, [v1Add(0n, 1)])).to.equal('resolved');
		await w.drain();
		expect(await w.start(1, [fulfil(0n, 1)])).to.equal('resolved');
		await w.drain();
		expect(w.stages(0, 2)).to.include('intent');
		expect(
			assetUpdateOfferedEnd(w.store(0), w.id, 0n, hashOf(1))
		).to.deep.equal({ end: 'fulfilled', preimage: preimageOf(1) });
	});

	it('I4. what was decoded is given for the same record, text, channel and side alone', () => {
		const { changesOf, encodeAssetUpdateIntent } = intents;
		const text = (change: AssetUpdateChange): string =>
			encodeAssetUpdateIntent(w.id, true, [change]).toString('hex');
		const record = { bytes: text(fee(300)) };
		const first = changesOf(w.id, true, record);
		expect(first).to.deep.equal([fee(300)]);
		expect(changesOf(w.id, true, record)).to.equal(first);
		expect(changesOf(w.id, true, { ...record })).to.not.equal(first);
		expect(() => changesOf('ab'.repeat(32), true, record)).to.throw(
			'Wrong asset update intent or channel'
		);
		record.bytes = text(fulfil(1n, 2));
		expect(changesOf(w.id, true, record)).to.deep.equal([fulfil(1n, 2)]);
		expect(changesOf(w.id, false, record)).to.deep.equal([
			{ ...fulfil(1n, 2), offeredBy: 'local' }
		]);
	});
});
