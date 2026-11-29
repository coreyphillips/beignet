/**
 * #2151 Step 5a, contract sections 4.1, 4.6 and 5 to 6.1 (with amendment
 * v2.1 items 1 to 3 and 7 to 10): quiet from the record to the
 * confirmation, the peer's messages parked in one turn and replayed at the
 * confirmation, payments both ways in the new type, a force close in the
 * window and after it, the listing, the depth, a restart after adoption
 * and a repeated splice_locked. Each case runs on both pairs.
 */
import { createHash } from 'crypto';
import { expect } from 'chai';
import { Transaction } from 'bitcoinjs-lib';
import { decodeChannelReestablishMessage } from '../../src/lightning/message/channel-reestablish';
import { scratch } from './helpers/channel-type-pairs';
import {
	BEIGNET_CUSTOM_MESSAGE_TYPE,
	BeignetCustomSubtype,
	encodeCustomMessage
} from '../../src/lightning/message/custom';
import {
	eventOf,
	FUNDING_TEXTS as F,
	MessageType
} from './helpers/conversion-funding';
import {
	never,
	PAIR_HEIGHT,
	type IWireMessage
} from './helpers/conversion-managers';
import {
	candidateOutpoint,
	candidateTx,
	closeOf,
	exitOn,
	forceExit,
	hasDepth,
	spent
} from './helpers/conversion-two-exits';
import { ChannelState } from '../../src/lightning/channel/types';
import {
	adoptBoth,
	adopted,
	callsOf,
	confirmedRows,
	deferred,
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

describe('Asset conversion adopted updates (#2151 Step 5a, sections 4.1, 4.6 and 5 to 6.1)', function () {
	this.timeout(180000);
	const s = scratch('conversion-adopted-updates-');
	after(() => s.release());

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
					expect(htlcCount(r, A), 'delivered after the confirmation').to.equal(
						before + 1
					);
					r.p.link.clearRules();
					r.p.link.release();
					await settleLong(r.p);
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

			it('U6 (5.3). a force close on the record funding after the confirmation is a close at the peer, and no update starts after it', async () => {
				const r = await lockRun(s, kind);
				await adoptBoth(r);
				const exit = forceExit(r, r.G);
				expect(exit).to.deep.equal({ ok: true, branch: 'candidate' });
				const tx = Transaction.fromBuffer(exitOn(r, r.G, r.cand));
				spent(r, r.K, tx, r.chain.tipHeight, candidateOutpoint(r));
				expect(closeOf(r.p.managers[r.K], r.p.id)?.state).to.equal(
					ChannelState.FORCE_CLOSED
				);
				expect(
					updateHeightOf(r, r.K),
					'no asset update after the close'
				).to.equal(undefined);
				expect(await pay(r, r.K)).to.not.equal(undefined);
			});

			it("U7. the listing after adoption names the record's funding txid and capacity, with the new type's balances, at both sides (5.4)", async () => {
				const r = await lockRun(s, kind);
				const before = r.p.managers[r.G].finalOpeningInfo(r.p.channelId)[0];
				expect(before.fundingTxid, 'the parent before').to.equal(r.parent);
				await adoptBoth(r);
				const value = BigInt(candidateTx(r).outs[r.candIndex].value);
				for (const i of [0, 1] as const) {
					const info = r.p.managers[i].finalOpeningInfo(r.p.channelId)[0];
					const recovery = (
						eventOf(r.p.stores[i], r.p.id, 'conversion-exits') as unknown as {
							candidate: {
								localRecovery: {
									localBalanceMsat: string;
									remoteBalanceMsat: string;
								};
							};
						}
					).candidate.localRecovery;
					expect(
						{
							fundingTxid: info.fundingTxid,
							fundingSatoshis: info.fundingSatoshis,
							localBalanceMsat: info.localBalanceMsat,
							remoteBalanceMsat: info.remoteBalanceMsat
						},
						'side ' + i
					).to.deep.equal({
						fundingTxid: r.cand,
						fundingSatoshis: value,
						localBalanceMsat: BigInt(recovery.localBalanceMsat),
						remoteBalanceMsat: BigInt(recovery.remoteBalanceMsat)
					});
				}
			});

			it("U8. the depth goes from the parent's hold to the record's with no false between, and holds by the lock depth rule after a restart (5.5, v2.1 item 3)", async () => {
				const r = await lockRun(s, kind);
				const i = r.K;
				const confirm = deferred();
				r.p.hosts[i].lockConfirm = (): Promise<void> => confirm.promise;
				const samples: boolean[] = [hasDepth(r, i)];
				await lockSide(r, r.G);
				samples.push(hasDepth(r, i));
				await lockSide(r, i);
				expect(adopted(r, i)).to.equal(true);
				samples.push(hasDepth(r, i));
				confirm.resolve();
				await settleLong(r.p);
				expect(confirmedRows(r, i)).to.have.length(1);
				samples.push(hasDepth(r, i));
				expect(
					samples,
					'before, at the lock, at the record, confirmed'
				).to.deep.equal([true, true, true, true]);
				await r.p.restart(i);
				await settleLong(r.p);
				r.p.managers[i].forgetFinalFundingConfirmation(r.p.channelId);
				r.p.managers[i].handleNewBlock(r.chain.tipHeight);
				r.p.managers[i].observeFinalFunding(r.p.id, r.cand, r.height, false);
				await settleLong(r.p);
				expect(
					hasDepth(r, i),
					'by the lock depth rule after a restart'
				).to.equal(true);
			});

			it("U9. a restart after adoption watches the record's funding once, takes updates and pays (6.1)", async () => {
				const r = await lockRun(s, kind);
				await adoptBoth(r);
				const parentDepth = r.p.watches[r.G].find((w) => w.txid === r.parent)
					?.depth;
				const marks = [r.p.watches[0].length, r.p.watches[1].length];
				for (const i of [0, 1] as const) await r.p.restart(i);
				await settleLong(r.p);
				for (const i of [0, 1] as const) {
					const watched = r.p.watches[i]
						.slice(marks[i])
						.filter((w) => w.txid === r.cand);
					expect(
						watched.map((w) => [w.outputIndex, w.depth]),
						'one watch of the record funding at ' + i
					).to.deep.equal([[r.candIndex, parentDepth]]);
					r.p.managers[i].handleNewBlock(r.chain.tipHeight);
					r.p.managers[i].observeFinalFunding(r.p.id, r.cand, r.height, false);
					r.p.managers[i].handleFundingConfirmed(
						r.p.channelId,
						r.cand as never
					);
				}
				await settleLong(r.p);
				for (const i of [0, 1] as const)
					expect(
						NEW_TYPE[kind] === 'asset'
							? updateHeightOf(r, i) !== undefined
							: updatesReadyOf(r, i),
						'ready after the restart at ' + i
					).to.equal(true);
				const before = htlcCount(r, r.K);
				expect(await pay(r, r.G)).to.equal(undefined);
				await settleLong(r.p);
				expect(htlcCount(r, r.K)).to.equal(before + 1);
			});

			it('U10. a repeated splice_locked naming the record funding after the confirmation is dropped silently (2.5)', async () => {
				const r = await lockRun(s, kind);
				await adoptBoth(r);
				const rows = lockKinds(r, r.G);
				const mark = r.p.link.sent.length;
				const recycled = r.p.recycled[r.G].length;
				const raw = spliceLockedFor(r, r.cand);
				deliverNow(r, r.G, [
					{ type: MessageType.SPLICE_LOCKED, payload: raw },
					{ type: MessageType.SPLICE_LOCKED, payload: raw }
				]);
				await settleLong(r.p);
				expect(warnings(r, r.G, mark)).to.deep.equal([]);
				expect(r.p.recycled[r.G].length).to.equal(recycled);
				expect(lockKinds(r, r.G)).to.deep.equal(rows);
				expect(
					r.p.errors[r.G].filter((e) => e.includes('splice'))
				).to.deep.equal([]);
			});
		});
	}
});
