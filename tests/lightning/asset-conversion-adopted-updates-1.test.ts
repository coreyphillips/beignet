/**
 * #2151 Step 5a, contract sections 4.1, 4.6, 5.1 and 5.2 (with amendment
 * v2.1 items 1, 2, 4 and 7 to 10): quiet from the record to the
 * confirmation, the peer's messages parked in one turn and replayed at the
 * confirmation, the parked and refused kinds and the 17th message, a peer
 * write that throws and a lasting refusal, payments both ways in the new
 * type, and a force close in the window. Each case runs on both pairs.
 * The cases after the confirmation are in
 * asset-conversion-adopted-updates-2.test.ts.
 */
import { createHash } from 'crypto';
import { expect } from 'chai';
import sinon from 'sinon';
import { Transaction } from 'bitcoinjs-lib';
import { decodeChannelReestablishMessage } from '../../src/lightning/message/channel-reestablish';
import { scratch } from './helpers/channel-type-pairs';
import {
	BEIGNET_CUSTOM_MESSAGE_TYPE,
	BeignetCustomSubtype,
	encodeCustomMessage
} from '../../src/lightning/message/custom';
import { FUNDING_TEXTS as F, MessageType } from './helpers/conversion-funding';
import {
	never,
	PAIR_HEIGHT,
	type IWireMessage
} from './helpers/conversion-managers';
import {
	candidateConfirmed,
	candidateOutpoint,
	closeOf,
	exitOn,
	forceExit,
	spent
} from './helpers/conversion-two-exits';
import { ChannelState } from '../../src/lightning/channel/types';
import {
	adoptBoth,
	adopted,
	callsOf,
	confirmedRows,
	deferred,
	depthOf,
	deliverNow,
	DIRECTION,
	LOCK_BASE_TEXTS,
	LOCK_TEXTS,
	lockBoth,
	lockKinds,
	lockRun,
	lockSide,
	NEW_TYPE,
	PAIRS,
	quietOf,
	recordsOf,
	releaseFields,
	reportsOf,
	settleLong,
	spliceLockedFor,
	updateHeightOf,
	updatesReadyOf,
	warnings,
	type ILockRun
} from './helpers/conversion-lock';

const other = (i: 0 | 1): 0 | 1 => (1 - i) as 0 | 1;
/** v2.3 item 1's report at a confirmation that reconnects. */
const RECONNECTS =
	"Asset conversion reconnects to exchange the new type's nonces";
const hashOf = (b: Buffer): Buffer => createHash('sha256').update(b).digest();

/** The listing's HTLC count on side i. */
const htlcCount = (r: ILockRun, i: 0 | 1): number =>
	Number(r.p.managers[i].finalOpeningInfo(r.p.channelId)[0]?.htlcCount ?? -1);

/** The next local HTLC id of side i's record. */
const nextLocalId = (r: ILockRun, i: 0 | 1): bigint =>
	BigInt(
		(recordsOf(r, i).at(-1)?.seed as { nextLocalId?: string } | undefined)
			?.nextLocalId ?? '0'
	);

/**
 * Side i offers an HTLC in the record's type: the plain add, or an asset
 * update round with one add. Returns undefined when it went, else the
 * refusal text.
 */
async function pay(
	r: ILockRun,
	i: 0 | 1,
	tag = 1
): Promise<string | undefined> {
	const m = r.p.managers[i];
	const hash = hashOf(Buffer.from('payment ' + tag + ' ' + i));
	try {
		if (NEW_TYPE[r.kind] === 'plain') {
			const out = m.addHtlc(
				r.p.channelId,
				1_000_000n,
				hash,
				PAIR_HEIGHT + 200,
				Buffer.alloc(1366)
			);
			return out.ok ? undefined : out.error;
		}
		const out = (await m.startAssetSpliceUpdate(r.p.channelId, [
			{
				kind: 'add',
				htlc: {
					id: nextLocalId(r, i) + BigInt(tag - 1),
					offeredBy: 'local',
					amountMsat: 1_000_000n,
					paymentHash: hash,
					cltvExpiry: PAIR_HEIGHT + 200,
					allocations: []
				}
			}
		] as never)) as { ok?: boolean; error?: string } | undefined;
		return out && out.ok === false ? out.error : undefined;
	} catch (e) {
		return (e as Error).message;
	}
}

/** Junk payloads of the kinds a released entry handles, keyed by name. */
function junk(r: ILockRun): Record<string, [number, Buffer]> {
	const id = r.p.channelId;
	const body = Buffer.concat([id, Buffer.alloc(96)]);
	return {
		update_add_htlc: [MessageType.UPDATE_ADD_HTLC, body],
		update_fulfill_htlc: [MessageType.UPDATE_FULFILL_HTLC, body],
		update_fail_htlc: [MessageType.UPDATE_FAIL_HTLC, body],
		update_fail_malformed_htlc: [MessageType.UPDATE_FAIL_MALFORMED_HTLC, body],
		update_fee: [MessageType.UPDATE_FEE, body],
		revoke_and_ack: [MessageType.REVOKE_AND_ACK, body],
		start_batch: [MessageType.START_BATCH, body],
		shutdown: [MessageType.SHUTDOWN, body],
		'an ASSET_UPDATE frame': [
			BEIGNET_CUSTOM_MESSAGE_TYPE,
			encodeCustomMessage(BeignetCustomSubtype.ASSET_UPDATE, body)
		],
		closing_complete: [MessageType.CLOSING_COMPLETE, body],
		closing_sig: [MessageType.CLOSING_SIG, body],
		splice: [MessageType.SPLICE, body],
		splice_ack: [MessageType.SPLICE_ACK, body],
		stfu: [MessageType.STFU, Buffer.concat([id, Buffer.from([1])])],
		tx_init_rbf: [MessageType.TX_INIT_RBF, body],
		tx_ack_rbf: [MessageType.TX_ACK_RBF, body]
	};
}
const PARKED = [
	'update_add_htlc',
	'update_fulfill_htlc',
	'update_fail_htlc',
	'update_fail_malformed_htlc',
	'update_fee',
	'revoke_and_ack',
	'start_batch',
	'shutdown',
	'an ASSET_UPDATE frame'
] as const;
const STILL_REFUSED = [
	'closing_complete',
	'closing_sig',
	'splice',
	'splice_ack',
	'stfu',
	'tx_init_rbf',
	'tx_ack_rbf'
] as const;

describe('Asset conversion adopted updates 1 (#2151 Step 5a, sections 4.1, 4.6, 5.1 and 5.2)', function () {
	this.timeout(180000);
	const s = scratch('conversion-adopted-updates-1-');
	after(() => s.release());
	afterEach(() => sinon.restore());

	for (const kind of PAIRS) {
		describe(`${kind} parent (${DIRECTION[kind]})`, () => {
			it('U1. from the record to the confirmation the channel is quiet: a local update gets the in-progress text; after the confirmation it goes (4.1)', async () => {
				const r = await lockRun(s, kind);
				const i = r.G;
				const confirm = deferred();
				r.p.hosts[i].lockConfirm = (): Promise<void> => confirm.promise;
				await lockBoth(r, r.K);
				expect(adopted(r, i)).to.equal(true);
				expect(confirmedRows(r, i)).to.deep.equal([]);
				expect(quietOf(r, i)).to.equal(true);
				expect(await pay(r, i)).to.equal(LOCK_BASE_TEXTS.inProgress);
				confirm.resolve();
				await settleLong(r.p);
				expect(confirmedRows(r, i)).to.have.length(1);
				expect(quietOf(r, i)).to.equal(false);
				const before = htlcCount(r, other(i));
				expect(await pay(r, i)).to.equal(undefined);
				await settleLong(r.p);
				expect(htlcCount(r, other(i)), 'delivered').to.equal(before + 1);
			});

			for (const via of ['splice_locked', 'TLV 5'] as const)
				it(`U2. the 4.6 burst (${via}): the peer's lock, its add and its commitment_signed in one turn, with our confirm delayed and then throwing once, are parked with no warning and no disconnect and delivered after the confirmation (4.6, v2.1 items 1, 2 and 8)`, async () => {
					const r = await lockRun(s, kind);
					const A = r.G;
					const B = r.K;
					const first = deferred();
					let confirms = 0;
					r.p.hosts[A].lockConfirm = (): Promise<void> | undefined =>
						++confirms === 1 ? first.promise : undefined;
					expect(await lockSide(r, A)).to.equal('ok');
					expect(lockKinds(r, B), 'B took our lock').to.deep.equal(['peer']);
					const fromB = (m: IWireMessage): boolean => m.from === B;
					r.p.link.hold(fromB);
					expect(await lockSide(r, B)).to.equal('ok');
					expect(adopted(r, B), 'B adopted').to.equal(true);
					expect(confirmedRows(r, B), 'B confirmed').to.have.length(1);
					if (via === 'TLV 5') {
						// B's lock is lost with the connection; its reestablish carries TLV 5.
						r.p.link.held.splice(0);
						r.p.disconnect();
						await r.p.settle();
						r.p.link.connected = true;
						r.p.managers.forEach((m, i) =>
							m.handlePeerReconnected(r.p.nodeIds[1 - i])
						);
						await settleLong(r.p);
						const re = r.p.link.held.find(
							(m) => m.type === MessageType.CHANNEL_REESTABLISH
						);
						expect(re, "B's reestablish").to.not.equal(undefined);
						expect(
							decodeChannelReestablishMessage(re!.payload, {
								finalTaproot: true
							}).myCurrentFundingLocked?.txid.toString('hex'),
							'TLV 5 names the candidate'
						).to.equal(Buffer.from(r.cand, 'hex').reverse().toString('hex'));
					}
					expect(await pay(r, B), "B's payment").to.equal(undefined);
					await settleLong(r.p);
					let burst = r.p.link.held.splice(0);
					if (via === 'TLV 5')
						burst = burst.filter((m) => m.type !== MessageType.SPLICE_LOCKED);
					if (NEW_TYPE[kind] === 'plain') {
						// A late copy of round N's commitment_signed stays a silent drop (v2.1 item 2).
						const copy = Buffer.from(
							String(releaseFields(r, A).peerCommit),
							'hex'
						);
						const at = burst.findIndex(
							(m) => m.type === MessageType.COMMITMENT_SIGNED
						);
						expect(at, "B's commitment_signed").to.be.greaterThan(-1);
						burst.splice(at, 0, { ...burst[at], payload: copy });
					}
					const mark = r.p.link.sent.length;
					const recycled = r.p.recycled[A].length;
					const before = htlcCount(r, A);
					deliverNow(r, A, burst);
					expect(
						lockKinds(r, A),
						'the peer event in the routing turn'
					).to.deep.equal(['local', 'peer']);
					await settleLong(r.p);
					expect(htlcCount(r, A), 'parked').to.equal(before);
					first.reject(new Error('host busy'));
					await settleLong(r.p);
					expect(reportsOf(r, A, LOCK_TEXTS.confirmFailed)).to.deep.equal([
						LOCK_TEXTS.confirmFailed + 'host busy'
					]);
					expect(htlcCount(r, A), 'still parked').to.equal(before);
					await lockSide(r, A);
					expect(confirmedRows(r, A)).to.have.length(1);
					if (via === 'TLV 5') {
						// v2.3 item 1: B's reestablish was handled before A's record, so
						// the connection's nonces are the parent's. A's confirmation drops
						// what it parked and reconnects once, with no warning; on the new
						// connection B retransmits, and the HTLC locks in on both sides.
						expect(
							r.p.recycled[A].length,
							'one disconnect at the confirmation'
						).to.equal(recycled + 1);
						expect(reportsOf(r, A, RECONNECTS)).to.deep.equal([RECONNECTS]);
						r.p.link.clearRules();
						r.p.link.held.splice(0);
						await r.p.reconnect();
						await settleLong(r.p);
						expect(htlcCount(r, A), 'locked in at A').to.equal(before + 1);
						expect(htlcCount(r, B), 'locked in at B').to.equal(htlcCount(r, A));
						expect(warnings(r, A, mark), 'no warning').to.deep.equal([]);
						expect(r.p.recycled[A].length, 'only that disconnect').to.equal(
							recycled + 1
						);
						for (const i of [A, B])
							expect(
								r.p.errors[i].filter((e) =>
									e.includes('Invalid final peer commitment partial signature')
								),
								'no refused signature at ' + i
							).to.deep.equal([]);
						return;
					}
					// A answers the replayed messages; B's revoke_and_ack that locks the
					// HTLC in at A is held by the rule until the link is released. B's
					// add and commitment_signed left the link with the burst, so only
					// their replay can deliver the HTLC.
					r.p.link.clearRules();
					r.p.link.release();
					await settleLong(r.p);
					expect(htlcCount(r, A), 'delivered after the confirmation').to.equal(
						before + 1
					);
					expect(warnings(r, A, mark), 'no warning').to.deep.equal([]);
					expect(r.p.recycled[A].length, 'no disconnect').to.equal(recycled);
					expect(htlcCount(r, B)).to.equal(htlcCount(r, A));
				});

			it('U3. parking: the parked kinds go with no warning; the closing, splice, stfu and rbf messages stay refused; a 17th parked message warns and disconnects, and the queue is dropped at the disconnect (4.6, v2.1 items 9 and 10)', async () => {
				const r = await lockRun(s, kind);
				const A = r.G;
				const B = r.K;
				r.p.hosts[A].lockConfirm = (): Promise<void> => never();
				// B locks first: A has B's lock on disk and parks from then on.
				expect(await lockSide(r, B)).to.equal('ok');
				expect(lockKinds(r, A)).to.deep.equal(['peer']);
				const set = junk(r);
				const peer = r.p.nodeIds[B];
				let mark = r.p.link.sent.length;
				for (const name of PARKED) {
					const [type, payload] = set[name];
					deliverNow(r, A, [{ type, payload }]);
				}
				await settleLong(r.p);
				expect(warnings(r, A, mark), 'parked').to.deep.equal([]);
				expect(r.p.link.connected).to.equal(true);
				for (const name of STILL_REFUSED) {
					mark = r.p.link.sent.length;
					const [type, payload] = set[name];
					r.p.managers[A].handleMessage(peer, type, payload);
					await settleLong(r.p);
					expect(warnings(r, A, mark), name).to.deep.equal([F.releasedUpdate]);
					await r.p.reconnect();
				}
				// Sixteen parked, then the 17th.
				mark = r.p.link.sent.length;
				const recycled = r.p.recycled[A].length;
				const [type, payload] = set.update_fee;
				for (let n = 0; n < 16; n++) deliverNow(r, A, [{ type, payload }]);
				await settleLong(r.p);
				expect(warnings(r, A, mark), 'sixteen parked').to.deep.equal([]);
				deliverNow(r, A, [{ type, payload }]);
				await settleLong(r.p);
				expect(warnings(r, A, mark), 'the 17th').to.deep.equal([
					F.releasedUpdate
				]);
				expect(r.p.recycled[A].length).to.equal(recycled + 1);
				// The queue went with the connection: the confirmation replays nothing.
				await r.p.reconnect();
				r.p.hosts[A].lockConfirm = (): undefined => undefined;
				mark = r.p.link.sent.length;
				await lockSide(r, A);
				await settleLong(r.p);
				expect(confirmedRows(r, A)).to.have.length(1);
				expect(warnings(r, A, mark), 'nothing replayed').to.deep.equal([]);
			});

			for (const from of ['giver', 'taker'] as const)
				it(`U4. payments run both ways in the new type after the confirmation (the ${from} pays first) (5.1, 5.2)`, async () => {
					const r = await lockRun(s, kind);
					await adoptBoth(r);
					const a = from === 'giver' ? r.G : r.K;
					const b = other(a);
					for (const i of [a, b])
						expect(
							NEW_TYPE[kind] === 'asset'
								? updateHeightOf(r, i) !== undefined
								: updatesReadyOf(r, i),
							'ready at ' + i
						).to.equal(true);
					const counts = [htlcCount(r, 0), htlcCount(r, 1)];
					expect(await pay(r, a, 1)).to.equal(undefined);
					await settleLong(r.p);
					expect(await pay(r, b, 1)).to.equal(undefined);
					await settleLong(r.p);
					for (const i of [0, 1] as const)
						expect(htlcCount(r, i), 'both HTLCs at ' + i).to.equal(
							counts[i] + 2
						);
				});

			it("U5. a force close in the window (4.1, v2.1 item 7): the exit is the record funding's, the peer sees it closed, and the confirmation still lands with a verify that refuses spent outputs", async () => {
				const r = await lockRun(s, kind);
				const A = r.G;
				const B = r.K;
				const confirm = deferred();
				r.p.hosts[A].lockConfirm = (): Promise<void> => confirm.promise;
				await lockBoth(r, B);
				expect(adopted(r, A)).to.equal(true);
				const verifies = callsOf(r, A, 'verifyConversionFunding').length;
				const exit = forceExit(r, A);
				expect(exit, 'the exit').to.deep.equal({
					ok: true,
					branch: 'candidate'
				});
				r.p.hosts[A].lockVerify = (): never => {
					throw new Error('the funding output is spent');
				};
				const tx = Transaction.fromBuffer(exitOn(r, A, r.cand));
				spent(r, B, tx, r.chain.tipHeight, candidateOutpoint(r));
				expect(closeOf(r.p.managers[B], r.p.id)?.state).to.equal(
					ChannelState.FORCE_CLOSED
				);
				confirm.resolve();
				await lockSide(r, A);
				expect(confirmedRows(r, A), 'confirmed after the close').to.have.length(
					1
				);
				expect(
					callsOf(r, A, 'verifyConversionFunding').length,
					'no verify after the record'
				).to.equal(verifies);
			});

			it('U2b (review pin). at the confirmation the depth is set before the first parked message is replayed (v2.1 item 8)', async () => {
				const r = await lockRun(s, kind);
				const A = r.G;
				const B = r.K;
				const first = deferred();
				r.p.hosts[A].lockConfirm = (): Promise<void> => first.promise;
				expect(await lockSide(r, A)).to.equal('ok');
				r.p.link.hold((m: IWireMessage): boolean => m.from === B);
				expect(await lockSide(r, B)).to.equal('ok');
				expect(await pay(r, B), "B's payment").to.equal(undefined);
				await settleLong(r.p);
				deliverNow(r, A, r.p.link.held.splice(0));
				await settleLong(r.p);
				expect(adopted(r, A), 'A adopted').to.equal(true);
				expect(confirmedRows(r, A), 'unconfirmed').to.deep.equal([]);
				// No depth before the confirmation, so only the step can set it.
				r.p.managers[A].forgetFinalFundingConfirmation(r.p.channelId);
				expect(depthOf(r, A), 'no depth before').to.equal(false);
				const seen: boolean[] = [];
				const m = r.p.managers[A] as unknown as Record<
					string,
					(...a: unknown[]) => unknown
				>;
				for (const name of ['handleMessage', 'handleAssetOpenFrame']) {
					const original = m[name];
					m[name] = function (this: unknown, ...a: unknown[]): unknown {
						seen.push(depthOf(r, A));
						return original.apply(this, a);
					};
				}
				first.resolve();
				await settleLong(r.p);
				expect(confirmedRows(r, A)).to.have.length(1);
				expect(seen.length, 'a replayed message').to.be.greaterThan(0);
				expect(seen[0], 'depth at the first replayed message').to.equal(true);
			});

			it('U5b (review pin). a confirm that failed before a force close in the window is asked again by a later observation, and lands (2.4 step 2)', async () => {
				const r = await lockRun(s, kind);
				const A = r.G;
				let confirms = 0;
				r.p.hosts[A].lockConfirm = (): undefined => {
					if (++confirms === 1) throw new Error('host busy');
					return undefined;
				};
				await lockBoth(r, r.K);
				expect(adopted(r, A)).to.equal(true);
				expect(confirmedRows(r, A), 'the first confirm failed').to.deep.equal(
					[]
				);
				expect(forceExit(r, A), 'the exit').to.deep.equal({
					ok: true,
					branch: 'candidate'
				});
				await lockSide(r, A);
				expect(confirmedRows(r, A), 'confirmed after the close').to.have.length(
					1
				);
				expect(confirms).to.equal(2);
			});

			// #2151 Step 5b (section 7) contains a throw in updateFinalDepth and
			// goes on with the step (asset-conversion-reorg-2.test.ts, R7), so the
			// catch is pinned here through a later step of it: the replay.
			it('U2c (review and recheck pin, moved by #2151 Step 5b section 7). a throw in the confirmation step after updateFinalDepth, here the replay, drops the rest unanswered, recycles the peer once and reports (v2.4 item 8, v2.5 item 3)', async () => {
				const r = await lockRun(s, kind);
				const A = r.G;
				const confirm = deferred();
				r.p.hosts[A].lockConfirm = (): Promise<void> => confirm.promise;
				await lockBoth(r, r.K);
				expect(adopted(r, A)).to.equal(true);
				// Two messages parked before the throw (v2.5 item 3): the first
				// replay throws, and the second is never replayed.
				const [type, payload] = junk(r).update_fee;
				const mark = r.p.link.sent.length;
				deliverNow(r, A, [
					{ type, payload },
					{ type, payload }
				]);
				await settleLong(r.p);
				expect(warnings(r, A, mark), 'parked').to.deep.equal([]);
				const handle = r.p.managers[A] as unknown as Record<
					string,
					(...a: unknown[]) => unknown
				>;
				const handleMessage = handle.handleMessage;
				let armed = true;
				let replays = 0;
				handle.handleMessage = function (
					this: unknown,
					...a: unknown[]
				): unknown {
					if (a[1] === type) replays++;
					if (armed && a[1] === type) {
						armed = false;
						throw new Error('planted replay failure');
					}
					return handleMessage.apply(this, a);
				};
				const recycled = r.p.recycled[A].length;
				const sent = r.p.link.sent.length;
				confirm.resolve();
				await settleLong(r.p);
				handle.handleMessage = handleMessage;
				expect(confirmedRows(r, A)).to.have.length(1);
				expect(armed, 'the replay was reached').to.equal(false);
				expect(replays, 'the second parked message is not replayed').to.equal(
					1
				);
				expect(reportsOf(r, A, 'planted replay failure')).to.deep.equal([
					'planted replay failure'
				]);
				expect(r.p.recycled[A].length, 'one recycle').to.equal(recycled + 1);
				expect(
					r.p.link.sent
						.slice(sent)
						.filter((w) => w.from === A && w.type !== MessageType.SPLICE_LOCKED)
						.map((w) => w.type),
					'nothing answers it'
				).to.deep.equal([]);
			});

			it('Z2 (review pin). a commitment_signed that does not name the candidate stays refused while parking (v2.1 items 2 and 9)', async () => {
				const r = await lockRun(s, kind);
				const A = r.G;
				r.p.hosts[A].lockConfirm = (): Promise<void> => never();
				expect(await lockSide(r, r.K)).to.equal('ok');
				expect(lockKinds(r, A), "the peer's lock").to.deep.equal(['peer']);
				const mark = r.p.link.sent.length;
				deliverNow(r, A, [
					{
						type: MessageType.COMMITMENT_SIGNED,
						payload: Buffer.concat([r.p.channelId, Buffer.alloc(96)])
					}
				]);
				await settleLong(r.p);
				expect(
					warnings(r, A, mark),
					'refused as at the base, not parked'
				).to.deep.equal([F.releasedUpdate]);
			});

			if (NEW_TYPE[kind] === 'asset')
				it('Z1 (review pin). no asset update height between the record and conversion-confirmed (5.1)', async () => {
					const r = await lockRun(s, kind);
					const i = r.K;
					const confirm = deferred();
					r.p.hosts[i].lockConfirm = (): Promise<void> => confirm.promise;
					expect(await lockSide(r, r.G)).to.equal('ok');
					expect(await lockSide(r, i)).to.equal('ok');
					expect(adopted(r, i), 'adopted').to.equal(true);
					expect(confirmedRows(r, i), 'unconfirmed').to.deep.equal([]);
					// The candidate's watch at the opening's depth reports it at depth.
					r.p.managers[i].handleFundingConfirmed(
						r.p.channelId,
						r.cand as never
					);
					await settleLong(r.p);
					const height = updateHeightOf(r, i);
					const quiet = quietOf(r, i);
					confirm.resolve();
					await settleLong(r.p);
					expect(quiet, 'still quiet').to.equal(true);
					expect(
						height,
						'asset update height before the confirmation'
					).to.equal(undefined);
				});

			it('U11. a peer write that throws clears parking: the message after it in the turn is refused as before the lock (a warning, then a disconnect), and the throw is reported once (v2.1 item 1)', async () => {
				const r = await lockRun(s, kind);
				const A = r.G;
				const store = r.p.stores[A] as unknown as Record<string, unknown>;
				const original = store.recordFinalConversionLock as
					| ((...a: unknown[]) => unknown)
					| undefined;
				store.recordFinalConversionLock = function (
					this: unknown,
					...a: unknown[]
				): unknown {
					if ((a[2] as { kind?: string } | undefined)?.kind === 'peer')
						throw new Error('peer write failed');
					return original?.apply(this, a);
				};
				const [type, payload] = junk(r).update_fee;
				const mark = r.p.link.sent.length;
				const recycled = r.p.recycled[A].length;
				deliverNow(r, A, [
					{
						type: MessageType.SPLICE_LOCKED,
						payload: spliceLockedFor(r, r.cand)
					},
					{ type, payload }
				]);
				await settleLong(r.p);
				expect(lockKinds(r, A), 'no peer event').to.deep.equal([]);
				expect(warnings(r, A, mark), 'refused once').to.deep.equal([
					F.releasedUpdate
				]);
				expect(r.p.recycled[A].length, 'one disconnect').to.equal(recycled + 1);
				expect(
					r.p.errors[A].filter((e) => e.includes('peer write failed')),
					'reported once'
				).to.have.length(1);
			});

			it('U12b (gap pin). a message parked before a lasting refusal is refused with it: one warning, then a disconnect (v2.1 item 4)', async () => {
				const r = await lockRun(s, kind);
				const A = r.G;
				(
					r.p.stores[A] as unknown as Record<string, unknown>
				).appendFinalChannelType = (): never => {
					throw new Error('refused for good');
				};
				expect(await lockSide(r, r.K)).to.equal('ok');
				expect(lockKinds(r, A), "the peer's lock").to.deep.equal(['peer']);
				const [type, payload] = junk(r).update_fee;
				const mark = r.p.link.sent.length;
				const recycled = r.p.recycled[A].length;
				deliverNow(r, A, [{ type, payload }]);
				await settleLong(r.p);
				expect(warnings(r, A, mark), 'parked').to.deep.equal([]);
				await lockSide(r, A);
				expect(adopted(r, A)).to.equal(false);
				expect(warnings(r, A, mark), 'refused at the fault').to.deep.equal([
					F.releasedUpdate
				]);
				expect(r.p.recycled[A].length, 'one disconnect').to.equal(recycled + 1);
			});

			it("U12. an append still refused after the peer's lock is a fault: reported once, the peer's messages refused as before the lock, and force close available (v2.1 item 4)", async () => {
				const r = await lockRun(s, kind);
				const A = r.G;
				(
					r.p.stores[A] as unknown as Record<string, unknown>
				).appendFinalChannelType = (): never => {
					throw new Error('refused for good');
				};
				expect(await lockSide(r, r.K)).to.equal('ok');
				expect(lockKinds(r, A), "the peer's lock").to.deep.equal(['peer']);
				await lockSide(r, A);
				await lockSide(r, A);
				expect(adopted(r, A)).to.equal(false);
				expect(lockKinds(r, A)).to.deep.equal(['peer', 'local']);
				expect(reportsOf(r, A, LOCK_TEXTS.adoptionRefused)).to.deep.equal([
					LOCK_TEXTS.adoptionRefused + 'refused for good'
				]);
				const [type, payload] = junk(r).update_fee;
				const mark = r.p.link.sent.length;
				deliverNow(r, A, [{ type, payload }]);
				await settleLong(r.p);
				expect(
					warnings(r, A, mark),
					'refused as before the lock'
				).to.deep.equal([F.releasedUpdate]);
				await r.p.reconnect();
				candidateConfirmed(r, A, r.height);
				expect(forceExit(r, A).ok, 'force close stays available').to.equal(
					true
				);
			});
		});
	}
});
