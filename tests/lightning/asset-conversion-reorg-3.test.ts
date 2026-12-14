/**
 * #2151 Step 5b, contract section 6.4 as replaced by amendment v1.1 items
 * 7 and 8 and v1.2 items 1, 2 and 5: the hold once the conversion journal
 * holds `reconcile` after the adoption. Local updates, splice starts and
 * (plain record) a cooperative close get the leftChain text; an asset
 * record has no update height and reads as an asset splice reconciliation;
 * the listing is ERRORED with its balances and no usable HTLC, until a
 * force close, which stays open on the record's exit and lists
 * FORCE_CLOSED; the hold survives a restart; the peer's messages are
 * refused in the routing turn with one warning per connection and one
 * disconnect per process, before FOT or the asset updates read them, and
 * never force close the channel; before the confirmation parking ends
 * silently; an unreadable conversion scope holds the channel (fail
 * closed); and a refused fulfil under a plain record records its preimage
 * only for the HTLC its id names. Each pair case runs on both pairs: the
 * plain parent gives an asset record, the asset parent a plain record.
 */
import { expect } from 'chai';
import { CONVERSION_LOCK_TEXTS } from '../../src/lightning/channel/asset-conversion-lock';
import { ChannelState } from '../../src/lightning/channel/types';
import { encodeUpdateFulfillHtlcMessage } from '../../src/lightning/message/channel-update';
import {
	BEIGNET_CUSTOM_MESSAGE_TYPE,
	BeignetCustomSubtype,
	encodeCustomMessage
} from '../../src/lightning/message/custom';
import { scratch } from './helpers/channel-type-pairs';
import {
	FUNDING_TEXTS as F,
	MessageType,
	plant
} from './helpers/conversion-funding';
import { never, PAIR_HEIGHT } from './helpers/conversion-managers';
import {
	closeOf,
	exitBroadcasts,
	forceExit,
	listedState,
	plantR5,
	SCRIPT
} from './helpers/conversion-two-exits';
import {
	adoptBoth,
	adopted,
	deliverNow,
	DIRECTION,
	listingOf,
	lockBoth,
	lockKinds,
	lockRun,
	lockSide,
	NEW_TYPE,
	PAIRS,
	paymentOf,
	payIn,
	remine,
	settleLong,
	updateHeightOf,
	warnings,
	type ILockRun
} from './helpers/conversion-lock';

const LEFT = CONVERSION_LOCK_TEXTS.leftChain;

const SPLICE_PLAN = {
	localDelta: '-10000',
	feeBudget: '2000',
	feerate: 1000,
	locktime: PAIR_HEIGHT,
	inputs: [],
	outputs: []
};

/** The refusal text of a local start, 'accepted', or a note that it never answered. */
async function refusal(start: () => unknown): Promise<string> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		const out = await Promise.race([
			Promise.resolve().then(start),
			new Promise((done) => {
				timer = setTimeout(
					() => done({ ok: false, error: 'no answer within 2 s' }),
					2000
				);
			})
		]);
		const r = out as { ok?: boolean; error?: string } | undefined;
		return r && r.ok === false ? String(r.error) : 'accepted';
	} catch (e) {
		return (e as Error).message;
	} finally {
		if (timer) clearTimeout(timer);
	}
}

/** Side i's local starts in the record's type: a payment, a splice and, on a plain record, a cooperative close. */
async function localStarts(
	r: ILockRun,
	i: 0 | 1,
	tag: string
): Promise<Record<string, string>> {
	const m = r.p.managers[i];
	const plain = NEW_TYPE[r.kind] === 'plain';
	return {
		payment: (await payIn(r, i, paymentOf(tag).hash)) ?? 'accepted',
		splice: await refusal(() =>
			plain
				? m.startFinalSplice(r.p.channelId, SPLICE_PLAN as never)
				: m.startAssetSplice(r.p.channelId, {
						fundingFeeratePerkw: 1000,
						minimumDepth: 3
				  } as never)
		),
		...(plain && {
			shutdown: await refusal(() => m.initiateShutdown(r.p.channelId, SCRIPT))
		})
	};
}
const heldStarts = (r: ILockRun): Record<string, string> => ({
	payment: LEFT,
	splice: LEFT,
	...(NEW_TYPE[r.kind] === 'plain' && { shutdown: LEFT })
});

/** Junk payloads of the kinds the hold refuses, keyed by name. */
function junk(r: ILockRun): Record<string, [number, Buffer]> {
	const id = r.p.channelId;
	const body = Buffer.concat([id, Buffer.alloc(96)]);
	return {
		update_add_htlc: [MessageType.UPDATE_ADD_HTLC, body],
		update_fee: [MessageType.UPDATE_FEE, body],
		commitment_signed: [MessageType.COMMITMENT_SIGNED, body],
		revoke_and_ack: [MessageType.REVOKE_AND_ACK, body],
		start_batch: [MessageType.START_BATCH, body],
		shutdown: [MessageType.SHUTDOWN, body],
		'an ASSET_UPDATE frame': [
			BEIGNET_CUSTOM_MESSAGE_TYPE,
			encodeCustomMessage(BeignetCustomSubtype.ASSET_UPDATE, body)
		],
		closing_complete: [MessageType.CLOSING_COMPLETE, body],
		splice: [MessageType.SPLICE, body],
		stfu: [MessageType.STFU, Buffer.concat([id, Buffer.from([1])])],
		tx_init_rbf: [MessageType.TX_INIT_RBF, body]
	};
}

/**
 * Record every message of the channel that reaches side i's final
 * transport (its queue and its batch collector) or its asset updates.
 */
function readersOf(r: ILockRun, i: 0 | 1): number[] {
	const seen: number[] = [];
	const m = r.p.managers[i] as unknown as {
		finalTransport?: Record<string, (...a: unknown[]) => unknown>;
		assetUpdates?: Record<string, (...a: unknown[]) => unknown>;
	};
	const wrap = (
		target: Record<string, (...a: unknown[]) => unknown> | undefined,
		name: string,
		typeOf: (a: unknown[]) => number | undefined
	): void => {
		const original = target?.[name];
		if (!target || typeof original !== 'function') return;
		target[name] = function (this: unknown, ...a: unknown[]): unknown {
			const type = typeOf(a);
			if (type !== undefined) seen.push(type);
			return original.apply(this, a);
		};
	};
	const ofChannel = (payload: unknown): boolean =>
		Buffer.isBuffer(payload) &&
		payload.length >= 32 &&
		payload.subarray(0, 32).equals(r.p.channelId);
	wrap(m.finalTransport, 'queue', (a) =>
		a[1] === r.p.id ? (a[2] as { type: number }).type : undefined
	);
	wrap(m.finalTransport, 'collectCommitmentBatch', (a) =>
		ofChannel(a[2]) ? (a[1] as number) : undefined
	);
	wrap(m.assetUpdates, 'collect', (a) =>
		ofChannel(a[2]) ? (a[1] as number) : undefined
	);
	wrap(m.assetUpdates, 'handle', (a) =>
		ofChannel(a[2]) ? (a[1] as number) : undefined
	);
	return seen;
}

type When = 'before' | 'after';

/**
 * A run whose taker reconciled (a re-mine of the candidate's block) after
 * its confirmation, or before it with a confirm that never answers; the
 * listing is read just before the hold. `beforeReconcile` runs on the
 * adopted side first.
 */
async function heldRun(
	s: ReturnType<typeof scratch>,
	kind: (typeof PAIRS)[number],
	when: When,
	beforeReconcile?: (r: ILockRun, i: 0 | 1) => Promise<void>
): Promise<{ r: ILockRun; i: 0 | 1; before: ReturnType<typeof listingOf> }> {
	const r = await lockRun(s, kind);
	const i = r.K;
	if (when === 'after') await adoptBoth(r);
	else {
		r.p.hosts[i].lockConfirm = (): Promise<void> => never();
		await lockBoth(r, r.G);
		expect(adopted(r, i), 'adopted').to.equal(true);
	}
	await beforeReconcile?.(r, i);
	const before = listingOf(r, i);
	remine(r);
	expect(await lockSide(r, i)).to.equal('ok');
	expect(lockKinds(r, i).at(-1), 'reconciled').to.equal('reconcile');
	return { r, i, before };
}

describe('Asset conversion reorganisation 3 (#2151 Step 5b, section 6.4, v1.1 items 7 and 8)', function () {
	this.timeout(180000);
	const s = scratch('conversion-reorg-3-');
	after(() => s.release());

	for (const kind of PAIRS) {
		describe(`${kind} parent (${DIRECTION[kind]}, ${NEW_TYPE[kind]} record)`, () => {
			for (const when of ['before', 'after'] as const)
				it(`J1 (${when} the confirmation). the hold refuses local starts with the leftChain text, lists ERRORED with the balances and no usable HTLC, survives a restart, and leaves the force close open on the record exit, which then lists FORCE_CLOSED (6.4, v1.1 item 7, v1.2 item 1)`, async () => {
					const { r, i, before } = await heldRun(s, kind, when);
					expect(await localStarts(r, i, 'J1 ' + kind), 'held').to.deep.equal(
						heldStarts(r)
					);
					if (NEW_TYPE[kind] === 'asset') {
						expect(updateHeightOf(r, i), 'no asset update height').to.equal(
							undefined
						);
						expect(
							r.p.stores[i].loadAssetSpliceFundingInfo(r.p.id).reconciliation,
							'an asset splice reconciliation'
						).to.equal(true);
					}
					const held = {
						...before,
						state: ChannelState.ERRORED,
						htlcUsable: false
					};
					expect(listingOf(r, i), 'the held listing').to.deep.equal(held);
					await r.p.restart(i);
					r.p.managers[i].restoreFinalOpeningBroadcasts();
					await settleLong(r.p);
					expect(
						await localStarts(r, i, 'J1b ' + kind),
						'held after a restart'
					).to.deep.equal(heldStarts(r));
					expect(listingOf(r, i), 'listed after a restart').to.deep.equal(held);
					// The record's funding reported again, as its watch does (5a U9).
					r.p.managers[i].handleNewBlock(r.chain.tipHeight);
					r.p.managers[i].observeFinalFunding(r.p.id, r.cand, r.height, false);
					r.p.managers[i].handleFundingConfirmed(
						r.p.channelId,
						r.cand as never
					);
					await settleLong(r.p);
					expect(forceExit(r, i), 'the force close').to.deep.equal({
						ok: true,
						branch: 'candidate'
					});
					expect(listedState(r, i), 'after the force close').to.equal(
						ChannelState.FORCE_CLOSED
					);
				});

			for (const when of ['before', 'after'] as const)
				it(`J2 (${when} the confirmation). the peer's messages under the hold are refused in the routing turn: one leftChain warning per connection, one disconnect across three reconnects, none reaches the final transport or the asset updates, and none force closes the channel (v1.1 item 7)`, async () => {
					const { r, i } = await heldRun(s, kind, when);
					const set = junk(r);
					const seen = readersOf(r, i);
					const recycled = r.p.recycled[i].length;
					const mark = r.p.link.sent.length;
					const broadcasts = r.p.broadcasts[i].length;
					const rounds: (keyof ReturnType<typeof junk>)[][] = [
						['update_add_htlc', 'commitment_signed'],
						['start_batch', 'update_fee'],
						['an ASSET_UPDATE frame', 'revoke_and_ack', 'shutdown'],
						['closing_complete', 'splice', 'stfu', 'tx_init_rbf']
					];
					const types: number[] = [];
					for (const [n, names] of rounds.entries()) {
						if (n > 0) await r.p.reconnect();
						const turn = names.map((name) => {
							const [type, payload] = set[name];
							types.push(type);
							return { type, payload };
						});
						deliverNow(r, i, turn);
						await settleLong(r.p);
					}
					expect(
						warnings(r, i, mark),
						'one warning per connection'
					).to.deep.equal([LEFT, LEFT, LEFT, LEFT]);
					expect(r.p.recycled[i].length, 'one disconnect').to.equal(
						recycled + 1
					);
					expect(
						seen.filter((t) => types.includes(t)),
						'nothing reached the final transport or the asset updates'
					).to.deep.equal([]);
					expect(closeOf(r.p.managers[i], r.p.id), 'no close').to.equal(
						undefined
					);
					expect(
						r.p.stores[i].loadFinalDaemonOpening(r.p.id)?.exitToBroadcast,
						'no exit requested'
					).to.equal(undefined);
					expect(exitBroadcasts(r, i, broadcasts), 'no exit').to.deep.equal([]);
				});

			it('J3. before the confirmation the hold goes first: local starts get the leftChain text, parking ends silently with what it held, and the peer gets one leftChain warning per connection and one disconnect across three reconnects (v1.1 item 7, v1.2 item 5)', async () => {
				let parkedMark = 0;
				const { r, i } = await heldRun(s, kind, 'before', async (r0, i0) => {
					// A peer update parked before the reconcile.
					parkedMark = r0.p.link.sent.length;
					const [type, payload] = junk(r0).update_fee;
					deliverNow(r0, i0, [{ type, payload }]);
					await settleLong(r0.p);
					expect(warnings(r0, i0, parkedMark), 'parked').to.deep.equal([]);
				});
				await lockSide(r, i);
				expect(
					warnings(r, i, parkedMark),
					'parking ended with no refusal'
				).to.deep.equal([]);
				expect(await localStarts(r, i, 'J3 ' + kind), 'held').to.deep.equal(
					heldStarts(r)
				);
				expect(listingOf(r, i).state, 'listed').to.equal(ChannelState.ERRORED);
				const recycled = r.p.recycled[i].length;
				const mark = r.p.link.sent.length;
				const [type, payload] = junk(r).update_fee;
				for (let n = 0; n < 3; n++) {
					if (n > 0) await r.p.reconnect();
					deliverNow(r, i, [
						{ type, payload },
						{ type, payload }
					]);
					await settleLong(r.p);
				}
				expect(
					warnings(r, i, mark),
					'one warning per connection'
				).to.deep.equal([LEFT, LEFT, LEFT]);
				expect(
					warnings(r, i, parkedMark).filter((w) => w === F.releasedUpdate),
					'never the released refusal'
				).to.deep.equal([]);
				expect(r.p.recycled[i].length, 'at most one disconnect').to.equal(
					recycled + 1
				);
			});

			it('J5. the hold fails closed: a recorded channel whose conversion scope does not read strictly is held, as a new process reads it (v1.1 item 7)', async () => {
				const r = await lockRun(s, kind);
				await adoptBoth(r);
				const i = r.K;
				expect(
					await payIn(r, i, paymentOf('J5 before ' + kind).hash),
					'not held before'
				).to.equal(undefined);
				await settleLong(r.p);
				plantR5(r, i);
				await r.p.restart(i);
				r.p.managers[i].restoreFinalOpeningBroadcasts();
				await settleLong(r.p);
				expect(await localStarts(r, i, 'J5 ' + kind), 'held').to.deep.equal(
					heldStarts(r)
				);
			});
		});
	}

	describe('J4. a refused update_fulfill_htlc under a plain record records its preimage only for the HTLC its id names (v1.1 item 8, v1.2 item 2)', () => {
		it('a mismatched id and preimage and an unknown id record and emit nothing; of two HTLCs under one hash only the named id settles; the message is still refused', async () => {
			const r = await lockRun(s, 'asset');
			expect(NEW_TYPE[r.kind], 'a plain record').to.equal('plain');
			await adoptBoth(r);
			const A = r.K;
			const one = paymentOf('J4 one');
			const two = paymentOf('J4 two');
			for (const p of [one, one, two])
				expect(await payIn(r, A, p.hash), 'A pays').to.equal(undefined);
			await settleLong(r.p);
			const offered = (
				r.p.managers[A].finalUpdateStatus(r.p.id)?.htlcs ?? []
			).filter((h) => h.offeredBy === 'local');
			const ids = (hash: Buffer): bigint[] =>
				offered.filter((h) => h.paymentHash.equals(hash)).map((h) => h.id);
			expect(ids(one.hash), 'two HTLCs under one hash').to.have.length(2);
			expect(ids(two.hash), 'one under the other').to.have.length(1);
			// The reconcile is written as the writer writes it, and the hold is
			// read from disk by a new process (6.4), so the base meets the fulfil.
			plant(r.p.stores[A], r.p.id, {
				kind: 'conversion-lock',
				digest: r.digest,
				event: {
					kind: 'reconcile',
					terms: {
						channelId: r.p.id,
						txid: r.cand,
						outputIndex: r.candIndex,
						finalDigest: r.digest,
						minimumDepth: r.depth
					}
				}
			});
			await r.p.restart(A);
			r.p.managers[A].restoreFinalOpeningBroadcasts();
			await settleLong(r.p);
			const known = (
				r.p.managers[A] as unknown as { _knownPreimages: Map<string, Buffer> }
			)._knownPreimages;
			const fulfilled: { id: bigint; preimage: string }[] = [];
			r.p.managers[A].on(
				'htlc:fulfilled',
				(cid: Buffer, id: bigint, preimage: Buffer) => {
					if (cid.equals(r.p.channelId))
						fulfilled.push({ id, preimage: preimage.toString('hex') });
				}
			);
			const fulfil = async (
				id: bigint,
				preimage: Buffer
			): Promise<string[]> => {
				const mark = r.p.link.sent.length;
				deliverNow(r, A, [
					{
						type: MessageType.UPDATE_FULFILL_HTLC,
						payload: encodeUpdateFulfillHtlcMessage({
							channelId: r.p.channelId,
							id,
							paymentPreimage: preimage
						})
					}
				]);
				await settleLong(r.p);
				const out = warnings(r, A, mark);
				await r.p.reconnect();
				return out;
			};
			expect(
				await fulfil(ids(two.hash)[0], one.preimage),
				'a mismatched id is refused'
			).to.deep.equal([LEFT]);
			expect(
				await fulfil(99n, one.preimage),
				'an unknown id is refused'
			).to.deep.equal([LEFT]);
			expect(fulfilled, 'nothing emitted').to.deep.equal([]);
			expect(known.has(one.hash.toString('hex')), 'nothing recorded').to.equal(
				false
			);
			const named = ids(one.hash)[1];
			expect(
				await fulfil(named, one.preimage),
				'the matching fulfil is still refused'
			).to.deep.equal([LEFT]);
			expect(known.get(one.hash.toString('hex'))?.toString('hex')).to.equal(
				one.preimage.toString('hex')
			);
			expect(fulfilled, 'only the named id settles').to.deep.equal([
				{ id: named, preimage: one.preimage.toString('hex') }
			]);
			expect(closeOf(r.p.managers[A], r.p.id), 'no close').to.equal(undefined);
			expect(
				await payIn(r, A, paymentOf('J4 held').hash),
				'the hold read from disk'
			).to.equal(LEFT);
		});
	});
});
