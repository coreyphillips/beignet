/**
 * #2151 Step 5a, contract sections 2.5, 5.3 to 5.5 and 6.1 (with amendment
 * v2.1 item 3 and v2.2 items 1 and 3): after the confirmation, a force
 * close on the record funding, the listing (and, U7b, since #2151 Step
 * 5c2a, a plain record over an adopted era 0 plain splice), the depth with
 * an opening at depth 6 and lockDepth 3, a restart after adoption, and a
 * repeated splice_locked. Each case runs on both pairs but U7b, which runs
 * on the plain one. The cases up to the confirmation are in
 * asset-conversion-adopted-updates-1.test.ts.
 */
import { createHash } from 'crypto';
import { expect } from 'chai';
import sinon from 'sinon';
import { Transaction } from 'bitcoinjs-lib';
import { scratch } from './helpers/channel-type-pairs';
import {
	eventOf,
	MessageType,
	startFunding
} from './helpers/conversion-funding';
import {
	decodeChannelReestablishMessage,
	encodeChannelReestablishMessage
} from '../../src/lightning/message/channel-reestablish';
import type { IWireMessage } from './helpers/conversion-managers';
import { PAIR_HEIGHT, STUB_COIN } from './helpers/conversion-managers';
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
	confirmedRows,
	convertAgain,
	deferred,
	deliverNow,
	DIRECTION,
	listedFundingOf,
	lockKinds,
	lockRun,
	lockRunOf,
	lockSide,
	NEW_TYPE,
	PAIRS,
	recordsOf,
	settleLong,
	spliceLockedFor,
	splicedPlainPair,
	updateHeightOf,
	updatesReadyOf,
	warnings,
	type ILockRun
} from './helpers/conversion-lock';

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

describe('Asset conversion adopted updates 2 (#2151 Step 5a, sections 2.5, 5.3 to 5.5 and 6.1)', function () {
	this.timeout(180000);
	const s = scratch('conversion-adopted-updates-2-');
	after(() => s.release());
	afterEach(() => {
		sinon.restore();
		STUB_COIN.salt = '';
	});

	for (const kind of PAIRS) {
		describe(`${kind} parent (${DIRECTION[kind]})`, () => {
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

			// Rewritten for #2151 Step 5c2a: the case stubbed
			// `loadFinalSpliceAttempts` to return the era 0 splice on a recorded
			// channel. Since 5c2a the reader returns the current era only, so
			// that state cannot occur, and the listing takes the era's adopted
			// splice ahead of the record's funding (5c2a v1.1 item 14). The
			// intent, a record's funding is listed and never the era 0 splice it
			// replaced, can break since 5c2a only on a plain record (an asset
			// record reads no plain attempt), so it is pinned through the real
			// reader on one: a plain opening spliced in era 0, to asset, and
			// back to plain (5c2a's G3 shape, the 5c2a diff review's S1).
			if (kind === 'plain')
				it("U7b. a plain record over an adopted era 0 plain splice (a spliced plain opening, to asset, back to plain): the record's era reads no attempt and the listing names record 2's funding and capacity, not the era 0 splice's (5.4, v2.2 item 3, through the real reader since 5c2a)", async () => {
					const f = await splicedPlainPair(s, 'none');
					const run = await startFunding(f.p, 0);
					await run.start.done;
					await settleLong(f.p);
					expect(run.start.error, 'side 0 starts the conversion').to.equal(
						undefined
					);
					const r = await lockRunOf(f.p);
					expect(r.parent, 'the parent is the era 0 splice').to.equal(
						f.child.getId()
					);
					await adoptBoth(r);
					const { r2 } = await convertAgain(r, ' U7b');
					await adoptBoth(r2);
					const value = String(candidateTx(r2).outs[r2.candIndex].value);
					for (const i of [0, 1] as const) {
						expect(
							recordsOf(r2, i).map((x) => x.type),
							'side ' + i + "'s records: record 2 is plain"
						).to.deep.equal(['asset', 'plain']);
						expect(
							r2.p.stores[i].loadFinalSpliceAttempts(r2.p.id),
							'side ' +
								i +
								"'s record 2 era reads no attempt: the era 0 splice is not in it"
						).to.deep.equal([]);
						expect(
							listedFundingOf(r2, i),
							'side ' +
								i +
								" lists record 2's funding and capacity, not the era 0 splice's"
						).to.deep.equal({
							outpoint: r2.cand + ':' + r2.candIndex,
							satoshis: value
						});
					}
				});

			it("U8. with an opening at depth 6 and lockDepth 3: the depth goes from the parent's hold to the record's with no false between, then the record counts at lockDepth by its observed height, before and after a restart (5.5, v2.1 item 3, v2.2 item 1)", async () => {
				const r = await lockRun(s, kind, { openingDepth: 6 });
				const i = r.K;
				expect(r.depth, 'lockDepth').to.equal(3);
				expect(
					r.p.stores[i].loadFinalDaemonOpening(r.p.id)?.candidate.minimumDepth,
					"the opening's depth"
				).to.equal(6);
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
				const at = async (height: number): Promise<boolean> => {
					r.p.managers[i].forgetFinalFundingConfirmation(r.p.channelId);
					r.p.managers[i].handleNewBlock(r.chain.tipHeight);
					r.p.managers[i].observeFinalFunding(r.p.id, r.cand, height, false);
					await settleLong(r.p);
					return hasDepth(r, i);
				};
				const ready = (): boolean =>
					NEW_TYPE[kind] === 'asset'
						? updateHeightOf(r, i) !== undefined
						: updatesReadyOf(r, i);
				for (const when of ['before a restart', 'after a restart'] as const) {
					if (when === 'after a restart') {
						await r.p.restart(i);
						await settleLong(r.p);
					}
					expect(
						await at(r.height + r.depth - 2),
						when + ': below lockDepth'
					).to.equal(false);
					expect(await at(r.height), when + ': at lockDepth, below 6').to.equal(
						true
					);
					expect(ready(), when + ': updates').to.equal(true);
				}
			});

			it("U9. a restart after adoption watches the record's funding once, takes updates and pays (6.1)", async () => {
				const r = await lockRun(s, kind);
				await adoptBoth(r);
				// The opening's depth (6.1); the plain pair records no parent watch.
				const parentDepth = r.p.stores[r.G].loadFinalOpening(r.p.id)
					?.minimumDepth;
				const marks = [r.p.watches[0].length, r.p.watches[1].length];
				// A start: the manager is built again and the node's startup
				// actions run (restoreFinalOpeningBroadcasts), as B9 and R4 do.
				for (const i of [0, 1] as const) {
					await r.p.restart(i);
					r.p.managers[i].restoreFinalOpeningBroadcasts();
				}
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

			// After the bound (v2.4 item 5) the peer's reestablish reaches the
			// validator unchanged. The plain record's refuses a TLV 5 naming the
			// parent; the asset record's knows the opening's funding (the parent
			// of a plain opening), so there it is a nonce entry naming the parent
			// that is refused (v2.5 item 1).
			it(`U10b (review and recheck pin). after a completed round in the new type, a reestablish naming the parent reaches the validator and is refused (v2.4 item 5, v2.5 item 1)`, async () => {
				const r = await lockRun(s, kind);
				await adoptBoth(r);
				const A = r.G;
				const B = r.K;
				const before = htlcCount(r, B);
				expect(await pay(r, A)).to.equal(undefined);
				await settleLong(r.p);
				expect(htlcCount(r, B), 'a completed round').to.equal(before + 1);
				r.p.disconnect();
				await r.p.settle();
				r.p.link.hold(
					(m: IWireMessage): boolean =>
						m.from === B && m.type === MessageType.CHANNEL_REESTABLISH
				);
				r.p.link.connected = true;
				r.p.managers.forEach((m, i) =>
					m.handlePeerReconnected(r.p.nodeIds[1 - i])
				);
				await settleLong(r.p);
				const re = r.p.link.held.find(
					(m) => m.type === MessageType.CHANNEL_REESTABLISH
				);
				expect(re, "B's reestablish").to.not.equal(undefined);
				r.p.link.clearRules();
				r.p.link.held.splice(0);
				const msg = decodeChannelReestablishMessage(re!.payload, {
					finalTaproot: true
				});
				const parent = Buffer.from(r.parent, 'hex').reverse();
				const plain = NEW_TYPE[kind] === 'plain';
				const payload = encodeChannelReestablishMessage(
					plain
						? {
								...msg,
								myCurrentFundingLocked: { txid: parent, retransmitFlags: 0 }
						  }
						: {
								...msg,
								nextLocalNonces: (msg.nextLocalNonces ?? []).map((x) => ({
									...x,
									fundingTxid: parent
								}))
						  }
				);
				const refusal = plain
					? 'Peer named an unknown locked funding transaction'
					: 'Asset reconnect verification funding set differs';
				const errors = r.p.errors[A].length;
				r.p.managers[A].handleMessage(
					r.p.nodeIds[B],
					MessageType.CHANNEL_REESTABLISH,
					payload
				);
				await settleLong(r.p);
				expect(
					r.p.errors[A].slice(errors).filter((e) => e.includes(refusal)),
					"the validator's refusal"
				).to.have.length(1);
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
