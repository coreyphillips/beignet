/**
 * #2151 Step 4c1, contract section 15.3: once released, the channel fails
 * closed (sections 8 and 10, and section 12's told pass). R1 to R7. Since
 * #2151 Step 4c2 (11.6) the force close and the close hooks are allowed
 * (R3), and N8's told residual, the restore refusal and the abandon hold's
 * releases are pinned here (Step 4c2, sections 6 to 8).
 */
import { createHash } from 'crypto';
import fs from 'fs';
import path from 'path';
import { expect } from 'chai';
import sinon from 'sinon';
import { Transaction } from 'bitcoinjs-lib';
import { SqliteStorage } from '../../src/lightning/storage/sqlite-storage';
import { assetTypePair, scratch } from './helpers/channel-type-pairs';
import {
	attemptEvents,
	attemptRowCount,
	conversionQuiet
} from './helpers/conversion-attempts';
import {
	abandoned,
	attemptOf,
	conversionTransportOf,
	conversionPair,
	never,
	PAIR_HEIGHT,
	startConversion,
	stubCoinWitnesses,
	tick,
	track,
	txAbort,
	type IConversionPair,
	nonceSeam,
	sentTerms,
	wrapAttemptRecorded
} from './helpers/conversion-managers';
import {
	abortsFrom,
	conversionRowCount,
	lastRowid,
	gate
} from './helpers/conversion-signing';
import {
	BEIGNET_CUSTOM_MESSAGE_TYPE,
	BeignetCustomSubtype,
	encodeCustomMessage
} from '../../src/lightning/message/custom';
import {
	broadcastsOf,
	candidateTxidOf,
	depsOf,
	eventOf,
	FUNDING_REUSED as R,
	FUNDING_TEXTS as F,
	fundingPair,
	giverSide,
	HOST_BOUND_MS,
	kindsOf,
	MessageType,
	plant,
	refusesClose,
	releasedEntry,
	startFunding,
	txSignaturesFrom,
	warningsFrom,
	watchesOf
} from './helpers/conversion-funding';

const fakeClock = (): sinon.SinonFakeTimers =>
	sinon.useFakeTimers({
		now: Date.now(),
		toFake: ['Date', 'setTimeout', 'clearTimeout']
	});
const SCRIPT = Buffer.from('0014' + '22'.repeat(20), 'hex');

interface IReleased {
	p: IConversionPair;
	G: 0 | 1;
	K: 0 | 1;
	txid: string;
}

/** Messages a released channel's peer may not send (10.2), as raw payloads. */
function refusedSet(p: IConversionPair): [string, number, Buffer][] {
	const id = p.channelId;
	const body = Buffer.concat([id, Buffer.alloc(96)]);
	return [
		['update_add_htlc', MessageType.UPDATE_ADD_HTLC, body],
		['update_fee', MessageType.UPDATE_FEE, body],
		[
			'commitment_signed not naming the candidate',
			MessageType.COMMITMENT_SIGNED,
			body
		],
		['revoke_and_ack', MessageType.REVOKE_AND_ACK, body],
		['start_batch', MessageType.START_BATCH, body],
		['shutdown', MessageType.SHUTDOWN, body],
		['closing_complete', MessageType.CLOSING_COMPLETE, body],
		['closing_sig', MessageType.CLOSING_SIG, body],
		['splice', MessageType.SPLICE, body],
		['splice_ack', MessageType.SPLICE_ACK, body],
		['stfu', MessageType.STFU, Buffer.concat([id, Buffer.from([1])])],
		['tx_init_rbf', MessageType.TX_INIT_RBF, body],
		['tx_ack_rbf', MessageType.TX_ACK_RBF, body],
		[
			'an ASSET_UPDATE frame',
			BEIGNET_CUSTOM_MESSAGE_TYPE,
			encodeCustomMessage(BeignetCustomSubtype.ASSET_UPDATE, body)
		]
	];
}

/**
 * Messages a released entry drops with no warning (8.2, S10). Since #2151
 * Step 5a (2.5) a splice_locked naming the candidate is taken as the peer's
 * lock (R2b), so the set holds the locks that stay silent drops: one naming
 * the parent and one naming another txid.
 */
function droppedSet(
	p: IConversionPair,
	parent: string
): [string, number, Buffer][] {
	const id = p.channelId;
	const body = Buffer.concat([id, Buffer.alloc(64)]);
	return [
		[
			'splice_locked naming the parent',
			MessageType.SPLICE_LOCKED,
			Buffer.concat([id, Buffer.from(parent, 'hex').reverse()])
		],
		[
			'splice_locked naming another txid',
			MessageType.SPLICE_LOCKED,
			Buffer.concat([id, Buffer.alloc(32, 0x5a)])
		],
		['tx_add_input', MessageType.TX_ADD_INPUT, body],
		['tx_add_output', MessageType.TX_ADD_OUTPUT, body],
		['tx_remove_input', MessageType.TX_REMOVE_INPUT, body],
		['tx_remove_output', MessageType.TX_REMOVE_OUTPUT, body],
		['tx_complete', MessageType.TX_COMPLETE, id],
		[
			'a subtype 98 frame',
			BEIGNET_CUSTOM_MESSAGE_TYPE,
			encodeCustomMessage(BeignetCustomSubtype.ASSET_SPLICE, body)
		],
		[
			'a subtype 99 frame',
			BEIGNET_CUSTOM_MESSAGE_TYPE,
			encodeCustomMessage(BeignetCustomSubtype.ASSET_SPLICE_CONSENT, body)
		]
	];
}

describe('Asset conversion release 1: fail closed (#2151 Step 4c1, 15.3)', function () {
	this.timeout(180000);
	const s = scratch('conversion-release-1-');
	after(() => s.release());
	afterEach(() => sinon.restore());

	async function released(
		kind: 'plain' | 'asset' = 'plain',
		options: Parameters<typeof fundingPair>[2] = {}
	): Promise<IReleased> {
		const p = await fundingPair(s, kind, options);
		const G = giverSide(p);
		await startFunding(p, 0);
		const K = (1 - G) as 0 | 1;
		for (const i of [G, K])
			expect(kindsOf(p, i), 'side ' + i + ' released').to.include(
				'conversion-released'
			);
		return { p, G, K, txid: candidateTxidOf(p.stores[G], p.id) };
	}
	const rowsOf = (p: IConversionPair): number[][] =>
		p.stores.map((st) => [
			attemptRowCount(st, p.id),
			conversionRowCount(st, p.id)
		]);
	const toldOf = (p: IConversionPair): number[] =>
		[0, 1].map((i) => abandoned(p, i as 0 | 1).length);

	it('R1. every end path after release, at both sides, withdraws nothing, drops nothing and tells no host; the channel stays quiet', async () => {
		const { p, G, K } = await released();
		for (const i of [G, K]) {
			expect(attemptOf(p.managers[i], p.id), 'no live attempt ' + i).to.equal(
				undefined
			);
			expect(releasedEntry(p.managers[i], p.id)?.role).to.equal(
				i === G ? 'giver' : 'taker'
			);
		}
		const rows = rowsOf(p);
		const told = toldOf(p);
		const clock = fakeClock();
		// A peer tx_abort to each side.
		p.link.inject(
			K,
			MessageType.TX_ABORT,
			txAbort(p.channelId, 'late taker abort')
		);
		p.link.inject(
			G,
			MessageType.TX_ABORT,
			txAbort(p.channelId, 'late giver abort')
		);
		await p.settle();
		// The transport's close end, at both sides.
		for (const i of [G, K])
			(
				conversionTransportOf(p.managers[i]) as unknown as {
					closed(id: string): void;
				}
			).closed(p.id);
		// A disconnect, then every bound passes: the deadline, the echo bound,
		// the phase and host bounds, the funding deadline and the giver timer.
		p.disconnect();
		await p.settle();
		await p.reconnect();
		for (let t = 0; t < 200_000; t += 5000) await tick(p, clock, 5000);
		for (const i of [G, K])
			expect(conversionQuiet(p.managers[i], p.id), 'quiet ' + i).to.equal(true);
		// destroy, as a shutdown does.
		for (const i of [G, K])
			(
				conversionTransportOf(p.managers[i]) as unknown as { destroy(): void }
			).destroy();
		await p.settle();
		expect(rowsOf(p), 'no withdrawal and no drop').to.deep.equal(rows);
		expect(toldOf(p), 'no abandonConversion').to.deep.equal(told);
		for (const i of [G, K])
			expect(kindsOf(p, i)).to.not.include('conversion-dropped');
	});

	describe('R2. peer messages after release', () => {
		it('R2. each message of 10.2 is refused with T.releasedUpdate (a warning, then a disconnect), and the ledger is unchanged', async () => {
			const { p, G, K } = await released();
			const ledger = (): unknown => p.stores[G].loadFinalUpdateStatus(p.id);
			const before = ledger();
			for (const [what, type, payload] of refusedSet(p)) {
				const mark = p.link.sent.length;
				p.link.inject(K, type, payload);
				await p.settle();
				expect(warningsFrom(p, G, mark), what).to.deep.equal([
					F.releasedUpdate
				]);
				expect(p.link.connected, what + ' disconnects').to.equal(false);
				expect(ledger(), what + ' ledger').to.deep.equal(before);
				await p.reconnect();
			}
		});

		it('R2. each drop of 8.2 is dropped with no warning and keeps the connection', async () => {
			const { p, G, K } = await released();
			const errors = p.errors[G].length;
			const parent = (
				eventOf(p.stores[G], p.id, 'conversion-exits') as unknown as {
					parent: { fundingTxid: string };
				}
			).parent.fundingTxid;
			for (const [what, type, payload] of droppedSet(p, parent)) {
				const mark = p.link.sent.length;
				p.link.inject(K, type, payload);
				await p.settle();
				expect(warningsFrom(p, G, mark), what).to.deep.equal([]);
				expect(abortsFrom(p, G, mark), what).to.deep.equal([]);
				expect(p.link.connected, what).to.equal(true);
			}
			expect(p.errors[G].slice(errors), 'nothing reported').to.deep.equal([]);
		});

		it("R2b. a splice_locked naming the candidate is taken as the peer's lock: one peer lock event, no warning and the connection kept (#2151 Step 5a, 2.5)", async () => {
			const { p, G, K, txid } = await released();
			const mark = p.link.sent.length;
			const lock = Buffer.concat([
				p.channelId,
				Buffer.from(txid, 'hex').reverse()
			]);
			p.link.inject(K, MessageType.SPLICE_LOCKED, lock);
			p.link.inject(K, MessageType.SPLICE_LOCKED, lock);
			await p.settle();
			expect(warningsFrom(p, G, mark)).to.deep.equal([]);
			expect(p.link.connected).to.equal(true);
			const locks = kindsOf(p, G).filter((k) => k === 'conversion-lock');
			expect(locks, 'one peer lock event').to.have.length(1);
		});

		it('R2. at the taker, a second giver tx_signatures is dropped with no warning', async () => {
			const { p, G, K } = await released();
			const packet = txSignaturesFrom(p, G)[0].payload;
			const mark = p.link.sent.length;
			p.link.inject(G, MessageType.TX_SIGNATURES, packet);
			await p.settle();
			expect(warningsFrom(p, K, mark)).to.deep.equal([]);
			expect(p.link.connected).to.equal(true);
		});
	});

	describe('R3. local closes after release', () => {
		const noExit = (p: IConversionPair, i: 0 | 1): unknown =>
			(
				p.stores[i] as unknown as {
					openingAuthority: { exitRequest(id: string): unknown };
				}
			).openingAuthority.exitRequest(p.id);

		/** The display txid side i's broadcast exit spends. */
		const spendsOf = (raw: Buffer): string =>
			Buffer.from(Transaction.fromBuffer(raw).ins[0].hash)
				.reverse()
				.toString('hex');
		const failHook = (p: IConversionPair, i: 0 | 1, reason: string): void =>
			(
				p.managers[i] as unknown as {
					finalTransport: {
						fail(peer: string, id: Buffer, reason: string): void;
					};
				}
			).finalTransport.fail(p.nodeIds[1 - i], p.channelId, reason);

		it("R3. initiateShutdown is still refused with T.releasedClose and requests no exit; the giver's forceClose and the taker's failure hook broadcast the parent exit (#2151 Step 4c2, 2.1)", async () => {
			const { p, G, K } = await released();
			for (const i of [G, K]) {
				const m = p.managers[i];
				const broadcasts = p.broadcasts[i].length;
				const shutdown = m.initiateShutdown(p.channelId, SCRIPT);
				expect(shutdown).to.deep.include({ ok: false, error: F.releasedClose });
				expect(noExit(p, i), 'no exit requested ' + i).to.not.be.ok;
				expect(p.broadcasts[i].length, 'nothing broadcast ' + i).to.equal(
					broadcasts
				);
			}
			const force = p.managers[G].forceClose(p.channelId, SCRIPT);
			expect(force.ok, String(force.error)).to.equal(true);
			expect(spendsOf(p.broadcasts[G].at(-1)!), 'the giver exit').to.equal(
				p.fundingTxid
			);
			const mark = p.broadcasts[K].length;
			failHook(p, K, 'final protocol failure');
			await p.settle();
			expect(p.errors[K], 'the failure is still emitted').to.include(
				'final protocol failure'
			);
			expect(noExit(p, K), 'an exit requested').to.be.ok;
			expect(
				p.broadcasts[K].slice(mark).map(spendsOf),
				'the taker exit'
			).to.deep.equal([p.fundingTxid]);
			for (const i of [G, K])
				expect(conversionQuiet(p.managers[i], p.id), 'quiet ' + i).to.equal(
					true
				);
		});

		it('R3. the asset splice close hook on an asset parent broadcasts the parent exit once the opening watch reports (#2151 Step 4c2, 2.1)', async () => {
			const { p, G, K } = await released('asset');
			for (const i of [G, K]) {
				const m = p.managers[i];
				m.restoreFinalOpeningBroadcasts();
				m.observeAssetOpeningAnchor(p.id, true, undefined, PAIR_HEIGHT);
				m.observeFinalFunding(p.id, p.fundingTxid, PAIR_HEIGHT, false);
				await p.settle();
				const splice = (m as unknown as { assetSplice?: object }).assetSplice;
				expect(splice, 'an asset splice transport').to.not.equal(undefined);
				const hooks = Object.values(splice!).find(
					(v) =>
						v &&
						typeof v === 'object' &&
						typeof (v as { close?: unknown }).close === 'function'
				) as { close(id: string): void };
				const broadcasts = p.broadcasts[i].length;
				hooks.close(p.id);
				await p.settle();
				expect(noExit(p, i), 'an exit requested ' + i).to.be.ok;
				expect(
					p.broadcasts[i].slice(broadcasts).map(spendsOf),
					'the parent exit ' + i
				).to.deep.equal([p.fundingTxid]);
				expect(conversionQuiet(p.managers[i], p.id)).to.equal(true);
			}
		});
	});

	it('R4. a restart after release keeps the record open, tells no host, stays quiet, refuses a payment and a new conversion, and restores the watch and the broadcast', async () => {
		const { p, G, K, txid } = await released();
		for (const i of [G, K]) {
			const rows = attemptRowCount(p.stores[i], p.id);
			const told = abandoned(p, i).length;
			await p.restart(i);
			expect(attemptRowCount(p.stores[i], p.id), 'open ' + i).to.equal(rows);
			expect(abandoned(p, i).length, 'no host told ' + i).to.equal(told);
			expect(conversionQuiet(p.managers[i], p.id), 'quiet ' + i).to.equal(true);
			const fee = p.managers[p.opener].updateChannelFee(p.channelId, 777);
			expect(fee.ok, 'payment ' + i).to.equal(false);
			expect(fee.error).to.equal(R.held);
			const before = [
				attemptRowCount(p.stores[i], p.id),
				conversionRowCount(p.stores[i], p.id),
				lastRowid(p.stores[i])
			];
			const errors = p.errors[i].length;
			const again = track(
				startConversion(p.managers[i], p.channelId, {
					reference: Buffer.alloc(8, 0x61)
				})
			);
			await p.settle();
			await again.done;
			expect(again.error, 'new conversion ' + i).to.equal(R.otherAttempt);
			// 10.1 item 1: the released channel itself refuses the start, so
			// the orphan rule never runs: no withdrawal is tried (no row, and
			// no "withdrawal could not be recorded" report) and no host is told.
			expect(
				[
					attemptRowCount(p.stores[i], p.id),
					conversionRowCount(p.stores[i], p.id),
					lastRowid(p.stores[i])
				],
				'the refusal writes nothing ' + i
			).to.deep.equal(before);
			expect(
				p.errors[i].slice(errors),
				'the refusal reports nothing ' + i
			).to.deep.equal([]);
			expect(abandoned(p, i).length, 'still no host told ' + i).to.equal(told);
			const b = broadcastsOf(p, i, txid).length;
			const w = watchesOf(p, i, txid);
			p.managers[i].restoreFinalOpeningBroadcasts();
			expect(watchesOf(p, i, txid), 'watch ' + i).to.equal(w + 1);
			expect(broadcastsOf(p, i, txid).length, 'rebroadcast ' + i).to.equal(
				b + 1
			);
		}
	});

	describe('R5. fail closed without a clean read (M2)', () => {
		const expectRefused = async (
			p: IConversionPair,
			i: 0 | 1
		): Promise<void> => {
			expect(conversionQuiet(p.managers[i], p.id), 'quiet').to.equal(true);
			expect(refusesClose(p.managers[i], p.id)).to.equal(F.releasedClose);
			expect(
				p.managers[i].initiateShutdown(p.channelId, SCRIPT)
			).to.deep.include({
				ok: false,
				error: F.releasedClose
			});
			const mark = p.link.sent.length;
			p.link.inject(
				(1 - i) as 0 | 1,
				MessageType.UPDATE_FEE,
				Buffer.concat([p.channelId, Buffer.alloc(4)])
			);
			await p.settle();
			expect(warningsFrom(p, i, mark)).to.deep.equal([F.releasedUpdate]);
			await p.reconnect();
		};

		it('R5. a malformed conversion scope with a release: quiet, refused and reported once with T.unreadable', async () => {
			const { p, G } = await released();
			plant(p.stores[G], p.id, {
				kind: 'conversion-other',
				digest: eventOf(p.stores[G], p.id, 'conversion-exits')!.digest
			});
			p.crash(G);
			await p.reconnect();
			await expectRefused(p, G);
			expect(
				p.errors[G].filter((e) => e.startsWith(F.unreadable))
			).to.have.length(1);
		});

		it('R5. a sweep whose listing throws: quiet and refused from the first use', async () => {
			const { p, G } = await released();
			p.crash(G, {
				afterCrash: () => {
					(
						p.stores[G] as unknown as {
							withdrawOpenConversionAttempts(): never;
						}
					).withdrawOpenConversionAttempts = (): never => {
						throw new Error('listing failed');
					};
				}
			});
			await p.reconnect();
			await expectRefused(p, G);
			expect(
				p.errors[G].filter((e) => e.includes('listing failed'))
			).to.have.length(1);
		});

		it('R5. a restart with no conversion host: quiet and refused, with nothing told', async () => {
			const { p, G, K } = await released();
			for (const i of [G, K]) {
				const told = abandoned(p, i).length;
				p.crash(i, { conversion: false });
				await p.reconnect();
				await expectRefused(p, i);
				expect(abandoned(p, i).length).to.equal(told);
			}
		});
	});

	describe('R5b. a first-use entry after the startup restore (diff review M2, N4)', () => {
		for (const way of ['the listing throws', 'restoreSwept throws'] as const)
			it(`R5b. ${way} at a taker restart: restoreFinalOpeningBroadcasts still restores the candidate watch and rebroadcasts it, and the channel stays quiet (M2)`, async () => {
				const { p, K, txid } = await released();
				p.crash(K, {
					afterCrash: () => {
						const store = p.stores[K] as unknown as Record<
							string,
							(...a: unknown[]) => unknown
						>;
						if (way === 'the listing throws')
							store.withdrawOpenConversionAttempts = (): never => {
								throw new Error('listing failed');
							};
						else {
							const read = store.releasedFinalConversions.bind(store);
							let thrown = false;
							store.releasedFinalConversions = (...a: unknown[]): unknown => {
								if (!thrown) {
									thrown = true;
									throw new Error('transient read failed');
								}
								return read(...a);
							};
						}
					}
				});
				await p.settle();
				const w = watchesOf(p, K, txid);
				const b = broadcastsOf(p, K, txid).length;
				// As the node does at chain startup, before any message of the channel.
				p.managers[K].restoreFinalOpeningBroadcasts();
				expect({
					watched: watchesOf(p, K, txid) - w,
					rebroadcast: broadcastsOf(p, K, txid).length - b
				}).to.deep.equal({ watched: 1, rebroadcast: 1 });
				expect(conversionQuiet(p.managers[K], p.id), 'quiet').to.equal(true);
			});

		it("R5c. a first-use entry drops the released attempt's subtype 98 and 99 frames with no warning (8.2, N4)", async () => {
			const { p, G, K } = await released('asset');
			p.crash(G, {
				afterCrash: () => {
					(
						p.stores[G] as unknown as {
							withdrawOpenConversionAttempts(): never;
						}
					).withdrawOpenConversionAttempts = (): never => {
						throw new Error('listing failed');
					};
				}
			});
			await p.reconnect();
			expect(conversionQuiet(p.managers[G], p.id), 'first use').to.equal(true);
			const attempt = Buffer.from(
				(
					attemptEvents(p.stores[G], p.id).filter(
						(e) => e.kind === 'conversion-attempt'
					) as unknown as { attempt: string }[]
				).at(-1)!.attempt,
				'hex'
			);
			const splice = (p.managers[G] as unknown as { assetSplice: object })
				.assetSplice as { custom(...a: unknown[]): void };
			const routed = sinon.spy(splice, 'custom');
			const mark = p.link.sent.length;
			p.link.inject(
				K,
				BEIGNET_CUSTOM_MESSAGE_TYPE,
				encodeCustomMessage(
					BeignetCustomSubtype.ASSET_SPLICE,
					Buffer.concat([Buffer.from([0x01, 0x01]), attempt, Buffer.alloc(32)])
				)
			);
			p.link.inject(
				K,
				BEIGNET_CUSTOM_MESSAGE_TYPE,
				encodeCustomMessage(
					BeignetCustomSubtype.ASSET_SPLICE_CONSENT,
					Buffer.concat([Buffer.from([0x01]), attempt, Buffer.alloc(64)])
				)
			);
			await p.settle();
			expect(
				routed.called,
				'not routed to the asset splice transport'
			).to.equal(false);
			expect(warningsFrom(p, G, mark)).to.deep.equal([]);
			expect(p.link.connected).to.equal(true);
		});
	});

	describe('R6. the hand-off window (M1, V2-M1)', () => {
		/** Side i's host answers, after running `during` at its call. */
		function onHostCall(
			p: IConversionPair,
			i: 0 | 1,
			during: () => void
		): void {
			p.hosts[i].fundingSigner = (
				_c,
				_d,
				unsigned,
				indices,
				prevouts
			): unknown => {
				during();
				return stubCoinWitnesses(unsigned, indices, prevouts);
			};
		}
		const expectHeld = (p: IConversionPair, i: 0 | 1, text: string): void => {
			expect(abortsFrom(p, i), 'no tx_abort').to.deep.equal([]);
			expect(abandoned(p, i), 'no abandonConversion').to.deep.equal([]);
			expect(
				attemptEvents(p.stores[i], p.id).map((e) => e.kind),
				'no withdrawal'
			).to.not.include('conversion-withdrawn');
			expect(conversionQuiet(p.managers[i], p.id), 'quiet').to.equal(true);
			expect(
				p.errors[i].filter((e) => e.includes(text)),
				'reported once'
			).to.have.length(1);
		};

		for (const role of ['giver', 'taker'] as const) {
			it(`R6 (${role}). a release append that lands and then throws: the read finds it and the packet is sent`, async () => {
				const p = await fundingPair(s, 'plain');
				const i =
					role === 'giver' ? giverSide(p) : ((1 - giverSide(p)) as 0 | 1);
				const authority = (
					p.stores[i] as unknown as {
						openingAuthority: {
							commitLifecycleEntry(slot: string, value: string): void;
						};
					}
				).openingAuthority;
				onHostCall(p, i, () => {
					const original = authority.commitLifecycleEntry.bind(authority);
					let thrown = false;
					authority.commitLifecycleEntry = (
						slot: string,
						value: string
					): void => {
						original(slot, value);
						if (!thrown && slot.startsWith('conversion/')) {
							thrown = true;
							authority.commitLifecycleEntry = original;
							throw new Error('wallet row failed after the device slot');
						}
					};
				});
				await startFunding(p, 0);
				expect(kindsOf(p, i)).to.include('conversion-released');
				expect(txSignaturesFrom(p, i), 'sent from disk').to.have.length(1);
				expectHeld(p, i, 'wallet row failed after the device slot');
			});

			for (const [what, arm] of [
				[
					'a throwing broadcast listener',
					(p: IConversionPair, i: 0 | 1): void => {
						p.managers[i].on('broadcast:tx', () => {
							throw new Error('broadcast listener failed');
						});
					}
				],
				[
					'a throwing watch listener',
					(p: IConversionPair, i: 0 | 1): void => {
						p.managers[i].on('watch:final-opening', () => {
							throw new Error('watch listener failed');
						});
					}
				],
				[
					'a throwing send',
					(p: IConversionPair, i: 0 | 1): void => {
						const deps = depsOf(p.managers[i]);
						const send = deps.send as (
							peer: string,
							type: number,
							raw: Buffer
						) => void;
						deps.send = (peer: string, type: number, raw: Buffer): void => {
							if (type === MessageType.TX_SIGNATURES)
								throw new Error('send failed');
							send(peer, type, raw);
						};
					}
				]
			] as const)
				it(`R6 (${role}). ${what} after the hand-off is contained and reported once; nothing ends`, async () => {
					const p = await fundingPair(s, 'plain');
					const i =
						role === 'giver' ? giverSide(p) : ((1 - giverSide(p)) as 0 | 1);
					arm(p, i);
					await startFunding(p, 0);
					expect(kindsOf(p, i)).to.include('conversion-released');
					expectHeld(
						p,
						i,
						what.includes('broadcast')
							? 'broadcast listener failed'
							: what.includes('watch')
							? 'watch listener failed'
							: 'send failed'
					);
				});

			it(`R6 (${role}). a release that appends nothing and a re-read that throws: no packet, no broadcast, no watch, no timer, quiet, one T.unreadable report`, async () => {
				const p = await fundingPair(s, 'plain');
				const G = giverSide(p);
				const i = role === 'giver' ? G : ((1 - G) as 0 | 1);
				onHostCall(p, i, () =>
					plant(p.stores[i], p.id, {
						kind: 'conversion-other',
						digest: eventOf(p.stores[i], p.id, 'conversion-exits')!.digest
					})
				);
				await startFunding(p, 0);
				const txid = candidateTxidOf(p.stores[G], p.id);
				expect(txSignaturesFrom(p, i), 'no packet').to.deep.equal([]);
				expect(broadcastsOf(p, i, txid), 'no broadcast').to.deep.equal([]);
				expect(watchesOf(p, i, txid), 'no watch').to.equal(0);
				const entry = releasedEntry(p.managers[i], p.id);
				expect(entry, 'an unreadable entry').to.not.equal(undefined);
				expect(entry!.wire, 'no wire').to.equal(undefined);
				expect(entry!.timer, 'no timer').to.equal(undefined);
				expect(conversionQuiet(p.managers[i], p.id)).to.equal(true);
				expect(abortsFrom(p, i)).to.deep.equal([]);
				expect(
					p.errors[i].filter((e) => e.startsWith(F.unreadable))
				).to.have.length(1);
			});
		}
	});

	it('R7. a crash between the withdrawal and the host answer is told once at the next start, then conversion-told; a second start tells nothing; a pre-step drop is skipped (V2-S6)', async () => {
		const p = await fundingPair(s, 'plain', { fundingSigner: 'decline' });
		const G = giverSide(p);
		const K = (1 - G) as 0 | 1;
		p.hosts[G].abandon = (): unknown => never();
		await startFunding(p, 0);
		expect(kindsOf(p, G)).to.deep.equal([
			'conversion-exits',
			'funding-reserved',
			'conversion-dropped'
		]);
		expect(
			eventOf(p.stores[G], p.id, 'conversion-dropped')!.attempt,
			'the drop names its attempt'
		).to.be.a('string');
		expect(kindsOf(p, K), 'the taker told at once').to.deep.equal([
			'conversion-exits',
			'conversion-dropped',
			'conversion-told'
		]);
		// A drop written before this step: no attempt.
		const exits = eventOf(p.stores[G], p.id, 'conversion-exits')!;
		plant(p.stores[G], p.id, { ...exits, digest: 'ee'.repeat(32) });
		plant(p.stores[G], p.id, {
			kind: 'conversion-dropped',
			digest: 'ee'.repeat(32)
		});
		p.hosts[G].abandon = (): unknown => undefined;
		const before = abandoned(p, G).length;
		p.crash(G);
		await p.settle();
		await p.reconnect();
		expect(
			abandoned(p, G).slice(before),
			'told once with RESTART'
		).to.deep.equal([R.restart]);
		expect(kindsOf(p, G).slice(-1)).to.deep.equal(['conversion-told']);
		expect(kindsOf(p, G).filter((k) => k === 'conversion-told')).to.have.length(
			1
		);
		p.crash(G);
		await p.settle();
		await p.reconnect();
		expect(abandoned(p, G).length, 'a second start tells nothing').to.equal(
			before + 1
		);
	});

	// Pinned both ways (attempt-nonce S4): with the first nonce repeated
	// through the seam and both stores' recorded-id readers wrapped, the
	// released attempt has the drop's id, as before the nonce; with a fresh
	// nonce it has another id, and the told pass still skips the drop.
	for (const id of ['the same id', 'a fresh id'] as const)
		for (const listing of ['a clean sweep', 'a listing that throws'] as const)
			it(`R7b. a restart (${listing}) tells no host for an untold drop of a released channel (${id}), and writes nothing (section 12, diff review M1)`, async () => {
				const p = await fundingPair(s, 'plain', { fundingSigner: 'decline' });
				const G = giverSide(p);
				const K = (1 - G) as 0 | 1;
				// Attempt 1: the giver declines its funding, and its host's abandon fails.
				p.hosts[G].abandon = (): unknown =>
					Promise.reject(new Error('host unavailable'));
				const mark = p.link.sent.length;
				await startFunding(p, 0);
				expect(kindsOf(p, G), 'attempt 1 dropped, untold').to.deep.equal([
					'conversion-exits',
					'funding-reserved',
					'conversion-dropped'
				]);
				const dropAttempt = (
					eventOf(p.stores[G], p.id, 'conversion-dropped') as {
						attempt?: string;
					}
				).attempt;
				// Attempt 2, identical terms: both sides release.
				if (id === 'the same id') {
					nonceSeam(p.managers[0]).next(sentTerms(p, 0, mark).nonce);
					for (const i of [0, 1] as const)
						wrapAttemptRecorded(p.stores[i], (): boolean => false);
				}
				p.hosts[G].abandon = (): unknown => undefined;
				p.hosts[0].fundingSigner = 'sign';
				p.hosts[1].fundingSigner = 'sign';
				await startFunding(p, 0);
				for (const i of [G, K])
					expect(kindsOf(p, i), 'side ' + i + ' released').to.include(
						'conversion-released'
					);
				const records = attemptEvents(p.stores[G], p.id).filter(
					(e) => e.kind === 'conversion-attempt'
				) as unknown as { attempt: string }[];
				if (id === 'the same id')
					expect(records.at(-1)!.attempt, 'the same attempt id').to.equal(
						dropAttempt
					);
				else
					expect(
						records.at(-1)!.attempt,
						'a different attempt id'
					).to.not.equal(dropAttempt);
				const rows = rowsOf(p);
				const before = p.hosts[G].calls('abandonConversion').length;
				p.crash(G, {
					afterCrash:
						listing === 'a listing that throws'
							? (): void => {
									(
										p.stores[G] as unknown as {
											withdrawOpenConversionAttempts(): never;
										}
									).withdrawOpenConversionAttempts = (): never => {
										throw new Error('listing failed');
									};
							  }
							: undefined
				});
				await p.settle();
				await p.reconnect();
				await p.settle();
				expect(
					p.hosts[G].calls('abandonConversion').slice(before),
					'no abandonConversion'
				).to.deep.equal([]);
				expect(rowsOf(p), 'nothing written').to.deep.equal(rows);
				expect(kindsOf(p, G)).to.not.include('conversion-told');
			});

	for (const who of ['giver', 'taker'] as const)
		it(`R7c. while the host has not answered the abandonConversion of an attempt, a same-id ${
			who === 'giver' ? 'start' : 'peer terms'
		} at the giver is refused with TOO_SOON; once it has answered, the same terms release (section 4)`, async () => {
			const TOO_SOON = 'Asset conversion repeats a withdrawn attempt too soon';
			const p = await fundingPair(s, 'plain', { fundingSigner: 'decline' });
			const G = giverSide(p);
			const K = (1 - G) as 0 | 1;
			const I = who === 'giver' ? G : K;
			const g = gate();
			p.hosts[G].abandon = (): unknown => g.wait;
			const mark = p.link.sent.length;
			await startFunding(p, I);
			expect(kindsOf(p, G), 'attempt 1 dropped').to.deep.equal([
				'conversion-exits',
				'funding-reserved',
				'conversion-dropped'
			]);
			const pending = p.hosts[G].calls('abandonConversion').at(-1)!;
			expect(pending.settled, 'its abandon is unanswered').to.not.equal(true);
			p.hosts[0].fundingSigner = 'sign';
			p.hosts[1].fundingSigner = 'sign';
			const rows = rowsOf(p);
			const asked = p.hosts[G].calls('signConversionFunding').length;
			// The same id (attempt-nonce 9.2 (b)): the initiator repeats its first
			// nonce through the seam for the second and third starts, and the
			// acceptor's recorded-id reader is wrapped so the id reaches the hold.
			const seam = nonceSeam(p.managers[I]);
			const nonce = sentTerms(p, I, mark).nonce;
			wrapAttemptRecorded(p.stores[1 - I], (): boolean => false);
			seam.next(nonce);
			const second = await startFunding(p, I);
			await second.start.done;
			if (who === 'giver')
				expect(second.start.error, 'the start').to.equal(TOO_SOON);
			else
				expect(abandoned(p, K).at(-1), "the giver's reply").to.equal(TOO_SOON);
			expect(rowsOf(p), 'nothing written').to.deep.equal(rows);
			expect(
				p.hosts[G].calls('signConversionFunding'),
				'no funding asked'
			).to.have.length(asked);
			g.open();
			await p.settle();
			expect(pending.settled, 'answered').to.equal(true);
			seam.next(nonce);
			await startFunding(p, I);
			for (const i of [G, K])
				expect(kindsOf(p, i), 'side ' + i + ' released').to.include(
					'conversion-released'
				);
		});
	it("N8. a channel the sweep left unreadable that reads cleanly on its first use, with no release and an open record: the orphan's host is told once in the same start and not at the next (#2151 Step 4c2, 6)", async () => {
		const p = await fundingPair(s, 'plain', {
			fundingSigner: (): unknown => never()
		});
		const G = giverSide(p);
		await startFunding(p, 0);
		expect(kindsOf(p, G), 'retained').to.include('conversion-exits');
		expect(kindsOf(p, G), 'not released').to.not.include('conversion-released');
		const sequence = attemptRowCount(p.stores[G], p.id);
		expect(sequence % 2, 'an open record').to.equal(1);
		const told = abandoned(p, G).length;
		p.crash(G, {
			afterCrash: () => {
				const store = p.stores[G] as unknown as {
					withdrawOpenConversionAttempts(reason: string): unknown;
				};
				const list = store.withdrawOpenConversionAttempts;
				store.withdrawOpenConversionAttempts = (): unknown => {
					store.withdrawOpenConversionAttempts = list;
					return [{ channelId: p.id, sequence, unreadable: true }];
				};
			}
		});
		// The start's own passes run first, as at a node's start; then the
		// first use reads the scope cleanly: no release, an orphan.
		await p.settle();
		expect(conversionQuiet(p.managers[G], p.id), 'not quiet').to.equal(false);
		await p.settle();
		await p.settle();
		expect(abandoned(p, G).length - told, 'told in the same start').to.equal(1);
		p.crash(G);
		await p.settle();
		await p.reconnect();
		await p.settle();
		expect(abandoned(p, G).length - told, 'not told again').to.equal(1);
	});

	it('Restore (pin, flipped by #2151 Step 7). an asset parent with a released conversion is repaired by the snapshot and the frame repair with nothing to restore, and nothing changes on disk (#2151 Step 4c2, 7)', async () => {
		const t = await assetTypePair(s, 0, 6);
		const p = await conversionPair(s, 'asset', {
			fundingSigner: 'sign',
			existing: {
				id: t.id,
				stores: t.devices.map((d) => d.store),
				roots: t.devices.map((d) => d.root),
				nodeIds: [t.bindings[0].nodeId, t.bindings[1].nodeId]
			}
		});
		const G = giverSide(p);
		await startFunding(p, 0);
		expect(kindsOf(p, G)).to.include('conversion-released');
		const snapshot = path.join(s.dir(), 'released.db');
		await p.stores[G].backup(snapshot);
		const frame = (
			p.stores[G] as unknown as {
				createAssetChannelRecoveryFrame(id: string): unknown;
			}
		).createAssetChannelRecoveryFrame(p.id);
		// A repair runs on a stopped wallet: close it first.
		p.stores[G].close();
		const disk = (): string[] =>
			[t.files[G], t.files[G] + '-wal'].map((f) =>
				fs.existsSync(f)
					? createHash('sha256').update(fs.readFileSync(f)).digest('hex')
					: 'absent'
			);
		const before = disk();
		const results = [
			SqliteStorage.repairAssetSpliceChannel(
				t.files[G],
				t.bindings[G],
				snapshot,
				p.id
			),
			SqliteStorage.repairAssetChannelFrame(
				t.files[G],
				t.bindings[G],
				frame as never
			)
		] as unknown as { openingRestored: boolean; currentType?: string }[];
		for (const result of results) {
			expect(result.openingRestored).to.equal(false);
			expect(result.currentType).to.equal('asset');
		}
		expect(disk(), 'nothing changed on disk').to.deep.equal(before);
		p.stores[G] = t.restart(G);
		p.crash(G);
	});

	describe('The abandon hold (#2151 Step 4c2, 8)', () => {
		const TOO_SOON = 'Asset conversion repeats a withdrawn attempt too soon';
		const signAgain = (p: IConversionPair): void => {
			p.hosts[0].fundingSigner = 'sign';
			p.hosts[1].fundingSigner = 'sign';
		};

		it('Hold (pin). the host bound passing releases the same-id hold, and the next start releases', async () => {
			const clock = fakeClock();
			const p = await fundingPair(s, 'plain', { fundingSigner: 'decline' });
			const G = giverSide(p);
			const K = (1 - G) as 0 | 1;
			p.hosts[G].abandon = (): unknown => never();
			const mark = p.link.sent.length;
			await startFunding(p, G);
			expect(kindsOf(p, G)).to.include('conversion-dropped');
			signAgain(p);
			// The same id for the second and third starts (attempt-nonce 9.2
			// (b)): the first nonce repeated through the seam, and the
			// acceptor's recorded-id reader wrapped so the third reaches the hold.
			const seam = nonceSeam(p.managers[G]);
			const nonce = sentTerms(p, G, mark).nonce;
			wrapAttemptRecorded(p.stores[K], (): boolean => false);
			seam.next(nonce);
			const second = await startFunding(p, G);
			await second.start.done;
			expect(second.start.error, 'held').to.equal(TOO_SOON);
			await tick(p, clock, HOST_BOUND_MS + 1000);
			seam.next(nonce);
			await startFunding(p, G);
			for (const i of [G, K])
				expect(kindsOf(p, i), 'side ' + i + ' released').to.include(
					'conversion-released'
				);
		});

		it('Hold (pin). a host whose abandonConversion throws releases the same-id hold at once, and the next start releases', async () => {
			const p = await fundingPair(s, 'plain', { fundingSigner: 'decline' });
			const G = giverSide(p);
			const K = (1 - G) as 0 | 1;
			p.hosts[G].abandon = (): unknown => {
				throw new Error('host abandon failed');
			};
			const mark = p.link.sent.length;
			await startFunding(p, G);
			expect(kindsOf(p, G)).to.include('conversion-dropped');
			p.hosts[G].abandon = (): unknown => undefined;
			signAgain(p);
			// The retry repeats the first nonce through the seam, and the
			// acceptor's recorded-id reader is wrapped, so the same id reaches
			// the hold (attempt-nonce V2-M1).
			const own = sentTerms(p, G, mark);
			nonceSeam(p.managers[G]).next(own.nonce);
			wrapAttemptRecorded(p.stores[K], (): boolean => false);
			const m2 = p.link.sent.length;
			await startFunding(p, G);
			expect(
				sentTerms(p, G, m2).attempt,
				'the retry carries the first id'
			).to.equal(own.attempt);
			for (const i of [G, K])
				expect(kindsOf(p, i), 'side ' + i + ' released').to.include(
					'conversion-released'
				);
		});
	});
});
