/**
 * #2317: a side whose own lock stands on the confirmed candidate, and whose
 * peer never locks it, holds the channel once the peer's lock is overdue,
 * instead of listing it NORMAL and usable on the parent the candidate
 * spent. From it, at that side:
 * - the channel is held by the conversion hold (#2151 Step 5b): ERRORED
 *   with its balances, no usable HTLC, the conversion listed held, and the
 *   host told once by a report;
 * - a local add, the peer's add and a cooperative close are refused with the
 *   hold's text;
 * - it survives a restart (the `conversion-peer-overdue` row);
 * - a force close takes the candidate's exit;
 * - the peer's lock, by `splice_locked` or by its reestablish, ends it and
 *   the adoption goes on.
 * Our lock on disk and the candidate's reported height are enough for it: a
 * proof or a host check that fails does not stop it.
 */
import { expect } from 'chai';
import { Transaction } from 'bitcoinjs-lib';
import { CONVERSION_LOCK_TEXTS } from '../../src/lightning/channel/asset-conversion-lock';
import { ChannelState } from '../../src/lightning/channel/types';
import {
	BEIGNET_CUSTOM_MESSAGE_TYPE,
	BeignetCustomSubtype,
	encodeCustomMessage
} from '../../src/lightning/message/custom';
import { finalBranchReaders } from '../../src/lightning/storage/final-branch-readers';
import { checkedFinalConversions } from '../../src/lightning/storage/final-conversion-exits';
import { scratch } from './helpers/channel-type-pairs';
import { kindsOf, MessageType } from './helpers/conversion-funding';
import { never, STUB_COIN } from './helpers/conversion-managers';
import { conversionEvents } from './helpers/conversion-signing';
import { deviceOf } from './helpers/conversion-input-release';
import { closeAt, rowsOf } from './helpers/conversion-stuck';
import {
	adoptBoth,
	adopted,
	confirmedRows,
	convertAgain,
	deliverNow,
	DIRECTION,
	expectPayment,
	listingOf,
	lockBoth,
	lockKinds,
	lockRun,
	lockSide,
	outcome,
	PAIRS,
	paymentOf,
	payIn,
	remine,
	reportsOf,
	settleLong,
	spliceLockedFor,
	warnings,
	type ILockRun
} from './helpers/conversion-lock';
import {
	candidateConfirmed,
	dropCandidate,
	exitOn,
	forceExit,
	listedState,
	report,
	SCRIPT,
	watchCandidateOutput
} from './helpers/conversion-two-exits';

/** The hold's text (#2317), exact. */
const HELD =
	'Asset conversion funding confirmed but the peer has not locked it';
const LEFT = CONVERSION_LOCK_TEXTS.leftChain;
const ROW = 'conversion-peer-overdue';
/** The blocks past the lock depth the peer has to lock. */
const BOUND = 6;

const other = (i: 0 | 1): 0 | 1 => (1 - i) as 0 | 1;

type Listing = ReturnType<typeof listingOf> & { held: unknown };

/** Side i's listing as the hold changes it, with the conversion's held flag. */
function heldListing(r: Pick<ILockRun, 'p'>, i: 0 | 1): Listing {
	const info = r.p.managers[i].finalOpeningInfo(r.p.channelId)[0];
	return { ...listingOf(r, i), held: info?.conversion?.held };
}

/** The listing a hold makes of `before`. */
const heldOf = (before: Listing): Listing => ({
	...before,
	state: ChannelState.ERRORED,
	htlcUsable: false,
	held: true
});

/** Side i's rows of the hold. */
const holdRows = (r: ILockRun, i: 0 | 1): string[] =>
	kindsOf(r.p, i).filter((k): boolean => k === ROW);

/** The tip at which the peer's lock is overdue. */
const overdueTip = (r: ILockRun): number => r.height + r.depth - 1 + BOUND;

/** Side i observes the candidate at `tip`. */
async function lockAt(r: ILockRun, i: 0 | 1, tip: number): Promise<void> {
	r.chain.extend(tip);
	expect(await lockSide(r, i)).to.equal('ok');
}

/** Side i alone locks, and its peer's lock goes overdue: its listing before the hold. */
async function overdue(r: ILockRun, i: 0 | 1): Promise<Listing> {
	const before = heldListing(r, i);
	expect(await lockSide(r, i)).to.equal('ok');
	await lockAt(r, i, overdueTip(r));
	expect(holdRows(r, i), 'held').to.deep.equal([ROW]);
	expect(heldListing(r, i), 'listed held').to.deep.equal(heldOf(before));
	return before;
}

/** Side i restarts, reads the chain's tip and is connected again. */
async function restarted(r: ILockRun, i: 0 | 1): Promise<void> {
	await r.p.restart(i);
	r.p.managers[i].handleNewBlock(r.chain.tipHeight);
	r.p.managers[i].restoreFinalOpeningBroadcasts();
	await r.p.reconnect();
}

/** The run as payIn reads it to offer in the parent's type, since this side adopted nothing. */
const parentKind = (r: ILockRun): ILockRun =>
	({ ...r, kind: r.kind === 'plain' ? 'asset' : 'plain' }) as ILockRun;

/** The peer's add, in the parent's type. */
function peerAdd(r: ILockRun): { type: number; payload: Buffer } {
	const body = Buffer.concat([r.p.channelId, Buffer.alloc(96)]);
	return r.kind === 'plain'
		? { type: MessageType.UPDATE_ADD_HTLC, payload: body }
		: {
				type: BEIGNET_CUSTOM_MESSAGE_TYPE,
				payload: encodeCustomMessage(BeignetCustomSubtype.ASSET_UPDATE, body)
		  };
}

/** The peer's splice_locked of the candidate. */
const peerLock = (r: ILockRun): { type: number; payload: Buffer } => ({
	type: MessageType.SPLICE_LOCKED,
	payload: spliceLockedFor(r, r.cand)
});

describe("A conversion the peer never locks holds the channel once the peer's lock is overdue (#2317)", function () {
	this.timeout(240000);
	const s = scratch('conversion-peer-overdue-');
	afterEach(() => {
		STUB_COIN.salt = '';
		s.release();
	});

	it('P0. the source exports the hold text exactly', () => {
		expect(
			(CONVERSION_LOCK_TEXTS as Record<string, string>).peerOverdue
		).to.equal(HELD);
	});

	for (const kind of PAIRS) {
		describe(`${kind} parent (${DIRECTION[kind]})`, () => {
			it('P1. the peer adopts, its confirm still out at a re-mine of the lock block, and is held for good: the first side is held at the bound, refuses updates and a cooperative close, and its force close takes the candidate', async () => {
				const r = await lockRun(s, kind);
				const a = r.G;
				const b = other(a);
				const before = heldListing(r, a);
				r.p.hosts[b].lockConfirm = (): Promise<void> => never();
				await lockBoth(r, a);
				expect(adopted(r, b), 'the second side adopts').to.equal(true);
				remine(r);
				for (const i of [a, b]) expect(await lockSide(r, i)).to.equal('ok');
				expect(lockKinds(r, b).at(-1)).to.equal('reconcile');
				expect(reportsOf(r, b, LEFT)).to.deep.equal([LEFT]);
				expect(lockKinds(r, a), 'two locks, no peer').to.deep.equal([
					'local',
					'local'
				]);
				await lockAt(r, a, overdueTip(r) - 1);
				expect(holdRows(r, a), 'below the bound').to.deep.equal([]);
				expect(heldListing(r, a)).to.deep.equal(before);

				await lockAt(r, a, overdueTip(r));
				expect(heldListing(r, a), 'listed held').to.deep.equal(heldOf(before));
				expect(reportsOf(r, a, HELD), 'the host is told').to.deep.equal([HELD]);
				expect(
					await payIn(parentKind(r), a, paymentOf('P1').hash),
					'its own add'
				).to.equal(HELD);
				expect(
					r.p.managers[a].initiateShutdown(r.p.channelId, SCRIPT).error,
					'a cooperative close'
				).to.equal(HELD);

				await lockAt(r, a, overdueTip(r) + 3);
				expect(holdRows(r, a), 'one row').to.deep.equal([ROW]);
				expect(reportsOf(r, a, HELD), 'one report').to.deep.equal([HELD]);

				await r.p.reconnect();
				const mark = r.p.link.sent.length;
				deliverNow(r, a, [peerAdd(r)]);
				await settleLong(r.p);
				expect(warnings(r, a, mark), "the peer's add").to.deep.equal([HELD]);
				await r.p.reconnect();
				expect(heldListing(r, a), 'still held').to.deep.equal(heldOf(before));

				candidateConfirmed(r, a, r.height);
				await settleLong(r.p);
				const sent = r.p.broadcasts[a].length;
				expect(forceExit(r, a)).to.deep.equal({
					ok: true,
					branch: 'candidate'
				});
				expect(listedState(r, a)).to.equal(ChannelState.FORCE_CLOSED);
				const exit = Transaction.fromBuffer(
					r.p.broadcasts[a].slice(sent).at(-1)!
				);
				expect(
					Buffer.from(exit.ins[0].hash).reverse().toString('hex')
				).to.equal(r.cand);
			});

			it('P2. a restart keeps the hold before any observation, and writes nothing more', async () => {
				const r = await lockRun(s, kind);
				const i = r.K;
				const before = await overdue(r, i);
				await r.p.restart(i);
				expect(heldListing(r, i).state).to.equal(ChannelState.ERRORED);
				r.p.managers[i].handleNewBlock(r.chain.tipHeight);
				r.p.managers[i].restoreFinalOpeningBroadcasts();
				await settleLong(r.p);
				await r.p.reconnect();
				await lockAt(r, i, overdueTip(r) + 2);
				expect(heldListing(r, i)).to.deep.equal(heldOf(before));
				expect(holdRows(r, i)).to.deep.equal([ROW]);
			});

			it("P3. the peer's late splice_locked ends the hold in its turn; the candidate is adopted at both sides and takes payments", async () => {
				const r = await lockRun(s, kind);
				const i = r.G;
				await overdue(r, i);
				deliverNow(r, i, [peerLock(r)]);
				expect(heldListing(r, i).held, 'ended in the turn').to.equal(undefined);
				await settleLong(r.p);
				expect(await lockSide(r, other(i))).to.equal('ok');
				for (const x of [0, 1] as const) {
					expect(adopted(r, x), 'side ' + x + ' adopts').to.equal(true);
					expect(confirmedRows(r, x)).to.have.length(1);
					const listed = heldListing(r, x);
					expect(listed.state).to.not.equal(ChannelState.ERRORED);
					expect(listed.held).to.equal(undefined);
				}
				await r.p.reconnect();
				await expectPayment(r, i, 'P3');
			});

			it('P3a. the update that follows the late lock in one turn is parked, not refused by the hold', async () => {
				const r = await lockRun(s, kind);
				const i = r.G;
				await overdue(r, i);
				// The confirm stays out, so what is parked is never replayed.
				r.p.hosts[i].lockConfirm = (): Promise<void> => never();
				const mark = r.p.link.sent.length;
				deliverNow(r, i, [peerLock(r), peerAdd(r)]);
				await settleLong(r.p);
				expect(adopted(r, i)).to.equal(true);
				expect(warnings(r, i, mark)).to.deep.equal([]);
				expect(r.p.link.connected).to.equal(true);
			});

			it('P3b. a peer that locked while disconnected ends the hold by its reestablish, and both adopt', async () => {
				const r = await lockRun(s, kind);
				const i = r.G;
				r.p.disconnect();
				await overdue(r, i);
				expect(await lockSide(r, other(i))).to.equal('ok');
				expect(heldListing(r, i).held, 'held until it returns').to.equal(true);
				await r.p.reconnect();
				await settleLong(r.p);
				for (const x of [0, 1] as const) {
					expect(await lockSide(r, x)).to.equal('ok');
					expect(adopted(r, x), 'side ' + x + ' adopts').to.equal(true);
					expect(heldListing(r, x).held).to.equal(undefined);
				}
			});

			it('P4. a first look at a candidate already past the bound, here or after a restart, leaves the peer until the next block', async () => {
				const r = await lockRun(s, kind, {}, BOUND + 20);
				const i = r.G;
				const before = heldListing(r, i);
				for (let n = 0; n < 2; n++) expect(await lockSide(r, i)).to.equal('ok');
				expect(lockKinds(r, i)).to.deep.equal(['local']);
				expect(holdRows(r, i), 'the same tip').to.deep.equal([]);
				await restarted(r, i);
				await lockAt(r, i, r.chain.tipHeight + 1);
				expect(holdRows(r, i), 'the first tip of a start').to.deep.equal([]);
				await lockAt(r, i, r.chain.tipHeight + 1);
				expect(holdRows(r, i), 'the next one').to.deep.equal([ROW]);
				expect(heldListing(r, i)).to.deep.equal(heldOf(before));
			});

			it('P5. a hold that cannot be written is reported once, holds nothing and is written at the next block', async () => {
				const r = await lockRun(s, kind);
				const i = r.G;
				const before = heldListing(r, i);
				const store = r.p.stores[i] as unknown as Record<string, unknown>;
				store.recordConversionPeerOverdue = (): never => {
					throw new Error('planted write failure');
				};
				expect(await lockSide(r, i)).to.equal('ok');
				await lockAt(r, i, overdueTip(r));
				await lockAt(r, i, overdueTip(r) + 1);
				expect(reportsOf(r, i, 'planted')).to.deep.equal([
					'planted write failure'
				]);
				expect(heldListing(r, i)).to.deep.equal(before);
				delete store.recordConversionPeerOverdue;
				await lockAt(r, i, overdueTip(r) + 2);
				expect(heldListing(r, i)).to.deep.equal(heldOf(before));
			});

			it('P6. an exit requested before the bound is never held', async () => {
				const r = await lockRun(s, kind);
				const i = r.G;
				expect(await lockSide(r, i)).to.equal('ok');
				candidateConfirmed(r, i, r.height);
				await settleLong(r.p);
				expect(forceExit(r, i).ok).to.equal(true);
				await lockAt(r, i, overdueTip(r) + 1);
				expect(holdRows(r, i)).to.deep.equal([]);
				expect(listedState(r, i)).to.equal(ChannelState.FORCE_CLOSED);
			});

			it('P7. the chain watcher brings the hold with its blocks', async () => {
				const r = await lockRun(s, kind);
				const i = r.K;
				const before = heldListing(r, i);
				const w = await watchCandidateOutput(r, i, r.height, {
					chain: r.chain
				});
				await settleLong(r.p);
				expect(lockKinds(r, i)).to.deep.equal(['local']);
				for (let tip = r.chain.tipHeight + 1; tip <= overdueTip(r); tip++) {
					expect(holdRows(r, i), 'before ' + tip).to.deep.equal([]);
					r.chain.extend(tip);
					w.backend.newBlock(tip, true);
					await w.settle();
					await settleLong(r.p);
				}
				expect(holdRows(r, i)).to.deep.equal([ROW]);
				expect(heldListing(r, i)).to.deep.equal(heldOf(before));
				w.stop();
			});

			it("P8. a later conversion, over a record's funding, is held and adopted late the same way", async () => {
				const first = await lockRun(s, kind);
				await adoptBoth(first);
				await first.p.reconnect();
				const { r2 } = await convertAgain(first, 'P8');
				const i = r2.G;
				await overdue(r2, i);
				expect(await lockSide(r2, other(i))).to.equal('ok');
				for (const x of [0, 1] as const) {
					expect(adopted(r2, x), 'side ' + x + ' adopts').to.equal(true);
					expect(heldListing(r2, x).held).to.equal(undefined);
				}
				await r2.p.reconnect();
				await expectPayment(r2, i, 'P8');
			});

			it('P9. the scope takes one overdue row, over our own lock alone, and the writer writes it once', async () => {
				const r = await lockRun(s, kind);
				const i = r.G;
				const released = conversionEvents(r.p.stores[i], r.p.id);
				const parse = (rows: unknown[]): string =>
					outcome((): unknown => checkedFinalConversions(rows));
				const INVALID = 'throws: Invalid conversion exits';
				const row = { kind: ROW, digest: r.digest };
				const terms = {
					channelId: r.p.id,
					txid: r.cand,
					outputIndex: r.candIndex,
					finalDigest: r.digest,
					minimumDepth: r.depth
				};
				const lock = (event: object, blockHeight?: number): object => ({
					kind: 'conversion-lock',
					digest: r.digest,
					event: { ...event, terms },
					...(blockHeight !== undefined && { blockHeight })
				});
				const local = lock(
					{ kind: 'local', blockHash: r.chain.hashAt(r.height) },
					r.height
				);
				const peer = lock({ kind: 'peer' });
				expect(parse([...released, local, row])).to.equal('ok');
				expect(parse([...released, local, row, peer])).to.equal('ok');
				expect(parse([...released, row]), 'no lock').to.equal(INVALID);
				expect(parse([...released, peer, local, row]), 'locked').to.equal(
					INVALID
				);
				expect(parse([...released, local, row, row]), 'twice').to.equal(
					INVALID
				);
				await overdue(r, i);
				const readers = finalBranchReaders(r.p.stores[i])!;
				expect(readers.recordConversionPeerOverdue(r.p.id, r.digest)).to.equal(
					false
				);
				expect(holdRows(r, i)).to.deep.equal([ROW]);
			});

			it('P10. a conversion both sides lock is never held, however deep', async () => {
				const r = await lockRun(s, kind);
				await adoptBoth(r);
				for (const i of [0, 1] as const) {
					await lockAt(r, i, overdueTip(r) + 2);
					expect(holdRows(r, i)).to.deep.equal([]);
					expect(reportsOf(r, i, HELD)).to.deep.equal([]);
					expect(heldListing(r, i).held).to.equal(undefined);
				}
			});

			it('P11. after a restart, a candidate past the proof window is held at the second tip', async () => {
				const r = await lockRun(s, kind);
				const i = r.G;
				const before = heldListing(r, i);
				expect(await lockSide(r, i)).to.equal('ok');
				await restarted(r, i);
				const past = r.height + 2016;
				await lockAt(r, i, past);
				expect(holdRows(r, i), 'the first tip').to.deep.equal([]);
				await lockAt(r, i, past + 1);
				expect(holdRows(r, i)).to.deep.equal([ROW]);
				expect(heldListing(r, i)).to.deep.equal(heldOf(before));
			});

			for (const [what, verify] of [
				[
					'throws',
					(): never => {
						throw new Error('planted verify failure');
					}
				],
				['never answers', (): Promise<void> => never()]
			] as const)
				it(`P12. after a restart, a host check that ${what} does not stop the hold`, async () => {
					const r = await lockRun(s, kind);
					const i = r.G;
					const before = heldListing(r, i);
					expect(await lockSide(r, i)).to.equal('ok');
					await restarted(r, i);
					r.p.hosts[i].lockVerify = verify;
					for (const tip of [overdueTip(r), overdueTip(r) + 1]) {
						expect(holdRows(r, i), 'before ' + tip).to.deep.equal([]);
						r.chain.extend(tip);
						// Not awaited: with no answer the observation does not end.
						void lockSide(r, i);
						await settleLong(r.p);
					}
					expect(holdRows(r, i)).to.deep.equal([ROW]);
					expect(heldListing(r, i)).to.deep.equal(heldOf(before));
				});

			it('P13. a throw after the device took the row holds the channel at once, listed held inside the one report, and a late lock ends it', async () => {
				const r = await lockRun(s, kind);
				const i = r.G;
				const before = heldListing(r, i);
				expect(await lockSide(r, i)).to.equal('ok');
				const seen: Listing[] = [];
				r.p.managers[i].on('error', (_id: unknown, text: string): void => {
					if (text === HELD) seen.push(heldListing(r, i));
				});
				const device = deviceOf(r.p.stores[i]);
				const commit = device.commitLifecycleEntry;
				device.commitLifecycleEntry = function (slot, value): void {
					commit.call(this, slot, value);
					if (!slot.startsWith('conversion/')) return;
					device.commitLifecycleEntry = commit;
					throw new Error('planted throw after the device');
				};
				await lockAt(r, i, overdueTip(r));
				expect(device.commitLifecycleEntry, 'it threw').to.equal(commit);
				expect(heldListing(r, i)).to.deep.equal(heldOf(before));
				expect(seen, 'in the report').to.deep.equal([heldOf(before)]);
				await lockAt(r, i, overdueTip(r) + 1);
				expect(holdRows(r, i)).to.deep.equal([ROW]);
				expect(reportsOf(r, i, HELD)).to.deep.equal([HELD]);
				deliverNow(r, i, [peerLock(r)]);
				expect(heldListing(r, i).held).to.equal(undefined);
				expect(heldListing(r, i).state).to.not.equal(ChannelState.ERRORED);
			});

			it('P14. a parent close that ends the held conversion ends the hold: with the close reorganised out the channel is as it was', async () => {
				const r = await lockRun(s, kind);
				const i = r.G;
				const before = heldListing(r, i);
				await overdue(r, i);
				// A reorganisation puts a close of the parent in the candidate's place.
				const tip = r.chain.tipHeight;
				r.chain.vanish(r.cand);
				r.chain.extend(tip + 1);
				expect(await lockSide(r, i, { height: undefined })).to.equal('ok');
				dropCandidate(r, i);
				const close = Transaction.fromBuffer(exitOn(r, other(i), r.parent));
				for (let d = 1; d <= 6; d++)
					await closeAt(r, [i], close, tip + 2, tip + 1 + d);
				expect(rowsOf(r, i, 'conversion-parent-closed')).to.have.length(1);
				// The close leaves the chain and the parent's output is unspent again.
				r.p.managers[i].handleNewBlock(tip + 8);
				report(r, i, r.parent, r.height - 1, true);
				await settleLong(r.p);
				expect(heldListing(r, i)).to.deep.equal(before);
			});

			it('P15. the host is told of the hold of each conversion of a channel', async () => {
				const r = await lockRun(s, kind);
				const i = r.G;
				await overdue(r, i);
				expect(await lockSide(r, other(i))).to.equal('ok');
				expect(await lockSide(r, i)).to.equal('ok');
				expect(adopted(r, i)).to.equal(true);
				await r.p.reconnect();
				const { r2 } = await convertAgain(r, 'P15');
				expect(await lockSide(r2, i)).to.equal('ok');
				await lockAt(r2, i, overdueTip(r2));
				expect(holdRows(r2, i)).to.deep.equal([ROW, ROW]);
				expect(reportsOf(r2, i, HELD)).to.deep.equal([HELD, HELD]);
			});
		});
	}
});
