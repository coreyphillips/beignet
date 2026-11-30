/**
 * #2151 Step 5a, contract section 7 (with amendment v2.1 items 4 and 14):
 * reestablish for the lock and the mixed state. Our TLV 5 before our lock,
 * after it, adopted but unconfirmed, and confirmed; the peer's TLV 5
 * naming the candidate, and naming the parent after our record; the mixed
 * state; our lock sent again on a new connection. Each case runs on both
 * pairs.
 */
import { expect } from 'chai';
import { Transaction } from 'bitcoinjs-lib';
import { decodeChannelReestablishMessage } from '../../src/lightning/message/channel-reestablish';
import { scratch } from './helpers/channel-type-pairs';
import { MessageType } from './helpers/conversion-funding';
import { never, type IWireMessage } from './helpers/conversion-managers';
import { exitBroadcasts } from './helpers/conversion-two-exits';
import {
	adopted,
	confirmedRows,
	deferred,
	DIRECTION,
	LOCK_BASE_TEXTS,
	lockKinds,
	lockRun,
	lockSide,
	lockedSent,
	PAIRS,
	settleLong,
	spliceLockedFor,
	warnings,
	type ILockRun
} from './helpers/conversion-lock';

const lockFrom =
	(i: 0 | 1) =>
	(m: IWireMessage): boolean =>
		m.from === i && m.type === MessageType.SPLICE_LOCKED;

/** The txid (display order) side i's next reestablish names in TLV 5, or 'none'. */
async function tlv5(r: ILockRun): Promise<[string, string]> {
	r.p.disconnect();
	await r.p.settle();
	const mark = r.p.link.sent.length;
	await r.p.reconnect();
	await settleLong(r.p);
	return [0, 1].map((i) => {
		const m = r.p.link.sent
			.slice(mark)
			.find((w) => w.from === i && w.type === MessageType.CHANNEL_REESTABLISH);
		if (!m) return 'none';
		const txid = decodeChannelReestablishMessage(m.payload, {
			finalTaproot: true
		}).myCurrentFundingLocked?.txid;
		return txid ? Buffer.from(txid).reverse().toString('hex') : 'none';
	}) as [string, string];
}

/** Nothing failed on side i since the marks: no warning, no unknown-funding error, no exit. */
function quietReestablish(
	r: ILockRun,
	i: 0 | 1,
	marks: { sent: number; broadcasts: number; errors: number }
): void {
	expect(warnings(r, i, marks.sent), 'no warning at ' + i).to.deep.equal([]);
	expect(
		r.p.errors[i]
			.slice(marks.errors)
			.filter((e) => e.includes(LOCK_BASE_TEXTS.unknownLocked)),
		'no unknown funding at ' + i
	).to.deep.equal([]);
	expect(
		exitBroadcasts(r, i, marks.broadcasts),
		'no exit at ' + i
	).to.deep.equal([]);
}
const marksOf = (
	r: ILockRun,
	i: 0 | 1
): { sent: number; broadcasts: number; errors: number } => ({
	sent: r.p.link.sent.length,
	broadcasts: r.p.broadcasts[i].length,
	errors: r.p.errors[i].length
});

describe('Asset conversion lock reestablish (#2151 Step 5a, section 7)', function () {
	this.timeout(180000);
	const s = scratch('conversion-lock-reestablish-');
	after(() => s.release());

	for (const kind of PAIRS) {
		describe(`${kind} parent (${DIRECTION[kind]})`, () => {
			it('E1. our TLV 5 names the parent before our lock, the candidate after it while the peer has not locked, the parent while adopted and unconfirmed, and the candidate once confirmed (4.6, v2.1 item 4)', async () => {
				const r = await lockRun(s, kind);
				const G = r.G;
				const K = r.K;
				expect((await tlv5(r))[G], 'before our lock').to.equal(r.parent);
				r.p.link.drop(lockFrom(G), true);
				await lockSide(r, G);
				expect(lockKinds(r, K), 'the peer has not locked').to.deep.equal([]);
				expect((await tlv5(r))[G], 'after our lock').to.equal(r.cand);
				// The peer's lock: G adopts; its confirmation waits.
				const confirm = deferred();
				r.p.hosts[G].lockConfirm = (): Promise<void> => confirm.promise;
				await lockSide(r, K);
				expect(adopted(r, G)).to.equal(true);
				expect(confirmedRows(r, G)).to.deep.equal([]);
				expect((await tlv5(r))[G], 'adopted, unconfirmed').to.equal(r.parent);
				confirm.resolve();
				await settleLong(r.p);
				expect(confirmedRows(r, G)).to.have.length(1);
				expect((await tlv5(r))[G], 'confirmed').to.equal(r.cand);
			});

			it("E2. the peer's TLV 5 naming the candidate is taken as its lock: one peer event, no refusal, and both adopt after the reestablish (7, v2.1 item 14)", async () => {
				const r = await lockRun(s, kind);
				const G = r.G;
				const K = r.K;
				// K's splice_locked never arrives: only its TLV 5 tells G.
				r.p.link.drop(lockFrom(K));
				await lockSide(r, K);
				expect(lockKinds(r, G)).to.deep.equal([]);
				const marks = marksOf(r, G);
				const names = await tlv5(r);
				expect(names[K], "K's TLV 5").to.equal(r.cand);
				expect(lockKinds(r, G), 'taken as the lock').to.deep.equal(['peer']);
				quietReestablish(r, G, marks);
				await lockSide(r, G);
				await settleLong(r.p);
				for (const i of [G, K]) {
					expect(adopted(r, i), 'adopted at ' + i).to.equal(true);
					expect(confirmedRows(r, i)).to.have.length(1);
				}
				expect(lockKinds(r, G)).to.deep.equal(['peer', 'local']);
			});

			it("E3. the peer's TLV 5 naming the parent after our record is accepted with no failure and no exit (7, v2.1 item 14)", async () => {
				const r = await lockRun(s, kind);
				const G = r.G;
				const K = r.K;
				r.p.hosts[G].lockConfirm = (): Promise<void> => never();
				// The peer's lock reaches G while K itself has not locked.
				r.p.link.inject(
					K,
					MessageType.SPLICE_LOCKED,
					spliceLockedFor(r, r.cand)
				);
				await settleLong(r.p);
				await lockSide(r, G);
				expect(adopted(r, G), 'our record').to.equal(true);
				expect(adopted(r, K)).to.equal(false);
				const marks = [marksOf(r, 0), marksOf(r, 1)];
				const names = await tlv5(r);
				expect(names[K], "K's TLV 5 names the parent").to.equal(r.parent);
				quietReestablish(r, G, marks[G]);
				quietReestablish(r, K, marks[K]);
				expect(r.p.link.connected).to.equal(true);
			});

			for (const confirmed of [true, false])
				it(`E4. the mixed state (${
					confirmed ? 'confirmed' : 'unconfirmed'
				} record on one side, a lock without adoption on the other): the reestablish fails nothing and broadcasts no exit, then both adopt and confirm (7)`, async () => {
					const r = await lockRun(s, kind);
					const G = r.G;
					const K = r.K;
					const confirm = deferred();
					if (!confirmed)
						r.p.hosts[G].lockConfirm = (): Promise<void> => confirm.promise;
					await lockSide(r, K);
					expect(lockKinds(r, G)).to.deep.equal(['peer']);
					r.p.link.cutAt(lockFrom(G));
					await lockSide(r, G);
					expect(adopted(r, G), 'G has the record').to.equal(true);
					expect(adopted(r, K), 'K has not adopted').to.equal(false);
					r.p.link.clearRules();
					const marks = [marksOf(r, 0), marksOf(r, 1)];
					await tlv5(r);
					quietReestablish(r, G, marks[G]);
					quietReestablish(r, K, marks[K]);
					if (!confirmed) {
						confirm.resolve();
						await settleLong(r.p);
					}
					await lockSide(r, K);
					await lockSide(r, G);
					for (const i of [G, K]) {
						expect(adopted(r, i), 'adopted at ' + i).to.equal(true);
						expect(confirmedRows(r, i), 'confirmed at ' + i).to.have.length(1);
					}
				});

			it('E5. our lock goes again on each new connection while we have not adopted, once per connection (7)', async () => {
				const r = await lockRun(s, kind);
				const K = r.K;
				r.p.link.drop(lockFrom(K), true);
				let mark = r.p.link.sent.length;
				await lockSide(r, K);
				expect(lockedSent(r, K, mark), 'first connection').to.deep.equal([
					r.cand
				]);
				for (const n of [1, 2]) {
					mark = r.p.link.sent.length;
					await tlv5(r);
					await lockSide(r, K);
					expect(lockedSent(r, K, mark), 'connection ' + (n + 1)).to.deep.equal(
						[r.cand]
					);
				}
				expect(adopted(r, K)).to.equal(false);
				expect(lockKinds(r, r.G)).to.deep.equal(['peer']);
			});

			it('E6. after the confirmation a reconnect sends no tx_signatures replay, no tx_abort for the candidate and no rebroadcast: the replay stopped with the entry (7)', async () => {
				const r = await lockRun(s, kind);
				await lockSide(r, r.G);
				await lockSide(r, r.K);
				await settleLong(r.p);
				for (const i of [0, 1] as const)
					expect(confirmedRows(r, i), 'confirmed at ' + i).to.have.length(1);
				const mark = r.p.link.sent.length;
				const broadcasts = [r.p.broadcasts[0].length, r.p.broadcasts[1].length];
				await tlv5(r);
				expect(
					r.p.link.sent
						.slice(mark)
						.filter(
							(m) =>
								m.type === MessageType.TX_SIGNATURES ||
								m.type === MessageType.TX_ABORT
						)
						.map((m) => m.from + ':' + m.name),
					'no replay'
				).to.deep.equal([]);
				for (const i of [0, 1] as const)
					expect(
						r.p.broadcasts[i]
							.slice(broadcasts[i])
							.filter((b) => Transaction.fromBuffer(b).getId() === r.cand),
						'no rebroadcast at ' + i
					).to.deep.equal([]);
			});
		});
	}
});
