/**
 * #2151 Step 5b review pins: guards of the code commits that no case of
 * the tests commit reached, each pinned by its rule (the mutants log names
 * them). The watcher's order of the successor tests (v1.1 item 4, N5), an
 * aborted plain splice candidate left unwatched at a start (v1.1 item 5),
 * a retraction counted only with the entry's ticket unchanged (6.3), a
 * confirmed entry that only forgets its send on a reconnect (v1.1 item 6),
 * the parser's refusal of any lock event but `reconcile` after the
 * confirmation (6.2), parking ended on `reconcile` before the confirmation
 * (v1.1 item 7), a held asset record never spendable (v1.1 item 7), the
 * guard's lower tip and lagging re-mine rules taken one at a time (v1.1
 * item 1), a confirmed entry quiet after a restart (6.1), the hold's peer
 * check (v1.1 item 7), the fulfil bound to an HTLC we offered (v1.2 item
 * 2), the lineage test's row count ahead of any record read (v1.1 item
 * 4), the record marker's own containment at the confirmation (section
 * 7), and a row count that throws leaving the hold off (6.4). The diff
 * review's D5 adds P16 to P20: the store's own aborted flag on a planted
 * aborted candidate, a reconciled entry that never retires, the inclusion
 * window's exact bound, the cooperative close refused on a held asset
 * record, and the store's fail-closed hold read for an asset record.
 */
import { expect } from 'chai';
import sinon from 'sinon';
import { CONVERSION_LOCK_TEXTS } from '../../src/lightning/channel/asset-conversion-lock';
import { encodeUpdateFulfillHtlcMessage } from '../../src/lightning/message/channel-update';
import * as bitcoin from 'bitcoinjs-lib';
import {
	ChainWatcher,
	computeScriptHash
} from '../../src/lightning/chain/chain-watcher';
import { finalBranchReaders } from '../../src/lightning/storage/final-branch-readers';
import type { ChannelManager } from '../../src/lightning/channel/channel-manager';
import { MessageType as M } from '../../src/lightning/message/types';
import { plainTypePair, scratch } from './helpers/channel-type-pairs';
import {
	buildConversion,
	openingParent,
	typed
} from './helpers/channel-type-record';
import { plainWire } from './helpers/final-plain-wire';
import {
	eventOf,
	fundingPair,
	giverSide,
	kindsOf,
	MessageType,
	plant,
	startFunding
} from './helpers/conversion-funding';
import { conversionPair, never } from './helpers/conversion-managers';
import {
	candidateTx,
	plantR5,
	SCRIPT,
	TwoExitBackend
} from './helpers/conversion-two-exits';
import {
	adoptBoth,
	adopted,
	anyLockedSent,
	hasConversionLock,
	callsOf,
	confirmedRows,
	deferred,
	deliverNow,
	depthOf,
	DIRECTION,
	laggingProof,
	lineageSpend,
	LOCK_BASE_TEXTS,
	lockBoth,
	lockKinds,
	lockRun,
	lockRunOf,
	lockSide,
	outcome,
	PAIRS,
	paymentOf,
	payIn,
	remine,
	retractsOf,
	settleLong,
	warnings,
	type ILockRun
} from './helpers/conversion-lock';

/** The release's lock terms, as the writer takes them. */
const termsOf = (r: ILockRun): Record<string, unknown> => ({
	channelId: r.p.id,
	txid: r.cand,
	outputIndex: r.candIndex,
	finalDigest: r.digest,
	minimumDepth: r.depth
});

/** Side i's conversion scope read strictly: 'ok' or the refusal. */
const strictRead = (r: ILockRun, i: 0 | 1): string =>
	outcome(() =>
		finalBranchReaders(r.p.stores[i])!.conversionLockState(r.p.id, r.digest)
	);

/** The final watches manager `m` arms for channel `id` from now on, by txid. */
function watchedTxids(m: ChannelManager, id: string): string[] {
	const out: string[] = [];
	m.on('watch:final-opening', (cid: Buffer, txid: string) => {
		if (cid.toString('hex') === id) out.push(txid);
	});
	return out;
}

describe('Asset conversion review pins (#2151 Step 5b)', function () {
	this.timeout(180000);
	const s = scratch('conversion-review-pins-5b-');
	after(() => s.release());
	afterEach(() => sinon.restore());

	/** Both release with the link cut at the taker's packet, so the giver has no conversion-funded (as asset-conversion-reestablish-reconcile.test.ts). */
	async function unfundedGiver(
		kind: (typeof PAIRS)[number]
	): Promise<ILockRun> {
		const p = await fundingPair(s, kind);
		const G = giverSide(p);
		const K = (1 - G) as 0 | 1;
		p.link.cutAt({ from: K, name: 'TX_SIGNATURES' });
		await startFunding(p, 0);
		p.link.clearRules();
		p.link.drop({ from: K, name: 'TX_SIGNATURES' });
		await p.reconnect();
		await settleLong(p);
		expect(kindsOf(p, G), 'the giver is unfunded').to.not.include(
			'conversion-funded'
		);
		return lockRunOf(p);
	}

	for (const kind of PAIRS)
		describe(`${kind} parent (${DIRECTION[kind]})`, () => {
			it("P1. the parent's watch asks the conversion successor before the lineage test: an adopted giver with no conversion-funded writes it from the candidate's spend (v1.1 item 4, N5)", async () => {
				const r = await unfundedGiver(kind);
				const G = r.G;
				r.p.hosts[G].lockConfirm = (): Promise<void> => never();
				expect(await lockSide(r, r.K)).to.equal('ok');
				expect(await lockSide(r, G)).to.equal('ok');
				expect(adopted(r, G), 'the giver adopted').to.equal(true);
				expect(kindsOf(r.p, G)).to.not.include('conversion-funded');
				const exits = eventOf(r.p.stores[G], r.p.id, 'conversion-exits') as
					| { parent: { funding: { fundingTxHex: string } } }
					| undefined;
				const parent = bitcoin.Transaction.fromHex(
					exits!.parent.funding.fundingTxHex
				);
				const cand = candidateTx(r);
				const backend = new TwoExitBackend();
				backend.setTransaction(parent);
				backend.setTransaction(cand);
				const out = parent.outs[r.parentIndex];
				backend.setHistory(computeScriptHash(Buffer.from(out.script)), [
					{ txid: parent.getId(), height: r.height - 10 },
					{ txid: r.cand, height: r.height }
				]);
				const m = r.p.managers[G];
				const watcher = new ChainWatcher({
					backend,
					channelManager: m,
					missingDebounceMs: 0,
					finalOutputClaims: () => []
				} as never);
				watcher.on('error', (): undefined => undefined);
				await watcher.start();
				backend.newBlock(r.chain.tipHeight);
				try {
					await watcher.watchFinalFundingOutput(
						r.p.channelId,
						parent.getId(),
						r.parentIndex,
						1,
						Buffer.from(out.script),
						out.value
					);
					for (let n = 0; n < 60; n++)
						await new Promise((done) => setImmediate(done));
					expect(kindsOf(r.p, G), "the giver's conversion-funded").to.include(
						'conversion-funded'
					);
				} finally {
					watcher.stop();
				}
			});

			it("P3. a retraction that resolves after a newer observation took the entry's ticket is asked again at the next one, once (6.3)", async () => {
				const r = await lockRun(s, kind);
				await adoptBoth(r);
				const i = r.G;
				const held = deferred();
				let n = 0;
				r.p.hosts[i].lockRetract = (): Promise<void> | undefined =>
					++n === 1 ? held.promise : undefined;
				remine(r);
				await lockSide(r, i);
				expect(lockKinds(r, i).at(-1)).to.equal('reconcile');
				expect(retractsOf(r, i), 'out').to.have.length(1);
				await lockSide(r, i);
				expect(retractsOf(r, i), 'not asked while out').to.have.length(1);
				held.resolve();
				await settleLong(r.p);
				await lockSide(r, i);
				expect(retractsOf(r, i), 'asked again').to.have.length(2);
				await lockSide(r, i);
				expect(retractsOf(r, i), 'then done').to.have.length(2);
			});

			it('P4. a confirmed entry only forgets its send on a reconnect: it observes nothing more (v1.1 item 6)', async () => {
				const r = await lockRun(s, kind);
				await adoptBoth(r);
				const i = r.K;
				let proved = 0;
				expect(
					await lockSide(r, i, {
						prove: (h) => {
							proved++;
							return r.chain.prove(r.cand, h);
						}
					})
				).to.equal('ok');
				expect(proved).to.equal(1);
				r.p.disconnect();
				await r.p.settle();
				await r.p.reconnect();
				await settleLong(r.p);
				expect(proved, 'no observation on the reconnect').to.equal(1);
			});

			it('P5. the parser refuses a local after conversion-confirmed (6.2)', async () => {
				const r = await lockRun(s, kind);
				await adoptBoth(r);
				const i = r.G;
				expect(strictRead(r, i)).to.equal('ok');
				plant(r.p.stores[i], r.p.id, {
					kind: 'conversion-lock',
					digest: r.digest,
					event: {
						kind: 'local',
						blockHash: 'cd'.repeat(32),
						terms: termsOf(r)
					},
					blockHeight: r.height + 1
				});
				expect(strictRead(r, i)).to.equal(
					'throws: ' + LOCK_BASE_TEXTS.invalidExits
				);
			});

			it('P6. before the confirmation reconcile ends parking and drops what it held (v1.1 item 7)', async () => {
				const r = await lockRun(s, kind);
				const i = r.K;
				r.p.hosts[i].lockConfirm = (): Promise<void> => never();
				await lockBoth(r, r.G);
				expect(adopted(r, i), 'adopted').to.equal(true);
				const body = Buffer.concat([r.p.channelId, Buffer.alloc(96)]);
				deliverNow(r, i, [{ type: MessageType.UPDATE_FEE, payload: body }]);
				await settleLong(r.p);
				const parked = (): unknown[] | undefined =>
					(
						r.p.managers[i] as unknown as {
							assetConversion: {
								released: Map<string, { parked?: unknown[] }>;
							};
						}
					).assetConversion.released.get(r.p.id)?.parked;
				expect(parked(), 'parked').to.have.length(1);
				remine(r);
				await lockSide(r, i);
				expect(lockKinds(r, i).at(-1)).to.equal('reconcile');
				expect(parked() ?? [], 'dropped').to.deep.equal([]);
			});

			it('P8. a tip below the highest seen writes nothing even for an anchor on another block, which then reconciles at the highest tip (v1.1 item 1)', async () => {
				const r = await lockRun(s, kind);
				await adoptBoth(r);
				const i = r.G;
				const tip = r.chain.tipHeight;
				const rows = lockKinds(r, i);
				remine(r);
				expect(await lockSide(r, i, { tip: tip - 1 })).to.equal('ok');
				expect(lockKinds(r, i), 'nothing at a lower tip').to.deep.equal(rows);
				expect(await lockSide(r, i, { tip })).to.equal('ok');
				expect(lockKinds(r, i)).to.deep.equal([...rows, 'reconcile']);
			});

			it('P9. an anchor on another block with fewer than lockDepth confirmations reconciles at once (v1.1 item 1)', async () => {
				const r = await lockRun(s, kind);
				await adoptBoth(r);
				const i = r.G;
				const rows = lockKinds(r, i);
				expect(
					await lockSide(r, i, {
						prove: laggingProof(r, 'ef'.repeat(32), r.depth - 1)
					})
				).to.equal('ok');
				expect(lockKinds(r, i)).to.deep.equal([...rows, 'reconcile']);
			});

			it('P10. after a restart the confirmed entry observes and asks no confirm, sends no splice_locked and confirms nothing again (6.1)', async () => {
				const r = await lockRun(s, kind);
				await adoptBoth(r);
				const i = r.K;
				await r.p.restart(i);
				r.p.managers[i].restoreFinalOpeningBroadcasts();
				await settleLong(r.p);
				const confirms = callsOf(r, i, 'confirmConversionFunding').length;
				const mark = r.p.link.sent.length;
				const rows = lockKinds(r, i);
				expect(await lockSide(r, i)).to.equal('ok');
				expect(lockKinds(r, i), 'no lock row').to.deep.equal(rows);
				expect(
					callsOf(r, i, 'confirmConversionFunding').length,
					'no confirm'
				).to.equal(confirms);
				expect(anyLockedSent(r, i, mark), 'no splice_locked').to.equal(0);
				expect(confirmedRows(r, i)).to.have.length(1);
			});

			it("P13. another peer's update naming the held channel is not the channel peer's: the channel peer still gets its warning and its one disconnect (v1.1 item 7)", async () => {
				const r = await lockRun(s, kind);
				await adoptBoth(r);
				const i = r.K;
				remine(r);
				expect(await lockSide(r, i)).to.equal('ok');
				expect(lockKinds(r, i).at(-1)).to.equal('reconcile');
				const body = Buffer.concat([r.p.channelId, Buffer.alloc(96)]);
				const recycled = r.p.recycled[i].length;
				const mark = r.p.link.sent.length;
				try {
					r.p.managers[i].handleMessage(
						'02' + 'ab'.repeat(32),
						MessageType.UPDATE_FEE,
						body
					);
				} catch {
					// Another peer's routing is today's, whatever it answers.
				}
				await settleLong(r.p);
				deliverNow(r, i, [{ type: MessageType.UPDATE_FEE, payload: body }]);
				await settleLong(r.p);
				expect(warnings(r, i, mark)).to.deep.equal([
					CONVERSION_LOCK_TEXTS.leftChain
				]);
				expect(r.p.recycled[i].length, 'one disconnect').to.equal(recycled + 1);
			});

			it('P17 (diff review D5, deviation 5). a reconciled entry never retires: past the inclusion window it stays, at runtime and at a start', async () => {
				const r = await lockRun(s, kind);
				await adoptBoth(r);
				const i = r.K;
				remine(r);
				expect(await lockSide(r, i)).to.equal('ok');
				expect(lockKinds(r, i).at(-1)).to.equal('reconcile');
				const far = r.height + 2020;
				r.chain.extend(far);
				expect(await lockSide(r, i, { tip: far })).to.equal('ok');
				expect(
					hasConversionLock(r.p.managers[i], r.p.id, r.cand),
					'kept at runtime'
				).to.equal(true);
				await r.p.restart(i);
				r.p.managers[i].handleNewBlock(far);
				r.p.managers[i].restoreFinalOpeningBroadcasts();
				expect(
					hasConversionLock(r.p.managers[i], r.p.id, r.cand),
					'registered at a start'
				).to.equal(true);
			});

			it('P18 (diff review D5, deviation 4). a confirmed entry keeps its check at depth 2,016 and retires at 2,017', async () => {
				const r = await lockRun(s, kind);
				await adoptBoth(r);
				const i = r.G;
				const at2016 = r.height + 2015;
				r.chain.extend(at2016 + 1);
				expect(await lockSide(r, i, { tip: at2016 })).to.equal('ok');
				expect(
					hasConversionLock(r.p.managers[i], r.p.id, r.cand),
					'depth 2,016 keeps it'
				).to.equal(true);
				expect(await lockSide(r, i, { tip: at2016 + 1 })).to.equal('ok');
				expect(
					hasConversionLock(r.p.managers[i], r.p.id, r.cand),
					'depth 2,017 retires it'
				).to.equal(false);
			});
		});

	it('P2. a start watches no aborted plain splice candidate of a recorded channel, and watches the others it lists (v1.1 item 5)', async () => {
		const r = await lockRun(s, 'plain');
		await adoptBoth(r);
		const i = r.K;
		await r.p.restart(i);
		const store = r.p.stores[i] as unknown as {
			finalFundingReferences(id: string): unknown[];
		};
		const real = store.finalFundingReferences.bind(store);
		const made = (tag: number): bitcoin.Transaction => {
			const tx = new bitcoin.Transaction();
			tx.version = 2;
			tx.addInput(Buffer.alloc(32, tag), 0);
			tx.addOutput(SCRIPT, 5000);
			return tx;
		};
		const [aborted, live] = [made(1), made(2)];
		const entry = (tx: bitcoin.Transaction, isAborted: boolean): unknown => ({
			txid: tx.getId(),
			outputIndex: 0,
			source: 'plain-splice',
			ref: { fundingTxHex: tx.toHex(), fundingOutputIndex: 0 },
			aborted: isAborted
		});
		sinon
			.stub(store, 'finalFundingReferences')
			.callsFake((id: string) => [
				...real(id),
				entry(aborted, true),
				entry(live, false)
			]);
		const m = r.p.managers[i];
		const watched = watchedTxids(m, r.p.id);
		m.restoreFinalOpeningBroadcasts();
		expect(watched, 'the other candidate').to.include(live.getId());
		expect(watched, 'not the aborted one').to.not.include(aborted.getId());
	});

	it('P7. a held asset record is never spendable: its funding at depth leaves the depth off (v1.1 item 7)', async () => {
		const r = await lockRun(s, 'plain');
		await adoptBoth(r);
		const i = r.K;
		r.p.managers[i].observeFinalFunding(r.p.id, r.cand, r.height, false);
		expect(depthOf(r, i), 'spendable before').to.equal(true);
		remine(r);
		expect(await lockSide(r, i)).to.equal('ok');
		expect(lockKinds(r, i).at(-1)).to.equal('reconcile');
		r.p.managers[i].observeFinalFunding(r.p.id, r.cand, r.height, false);
		expect(depthOf(r, i), 'held').to.equal(false);
	});

	it("P11. a refused fulfil naming an HTLC the peer offered, with that HTLC's preimage, records and settles nothing (v1.2 item 2)", async () => {
		const r = await lockRun(s, 'asset');
		await adoptBoth(r);
		const A = r.K;
		const B = r.G;
		const theirs = paymentOf('P11 theirs');
		const ours = paymentOf('P11 ours');
		// The peer's HTLC first, so a reader that ignored the direction would
		// meet it before ours.
		expect(await payIn(r, B, theirs.hash), 'B pays').to.equal(undefined);
		await settleLong(r.p);
		expect(await payIn(r, A, ours.hash), 'A pays').to.equal(undefined);
		await settleLong(r.p);
		const peerHtlc = (
			r.p.managers[A].finalUpdateStatus(r.p.id)?.htlcs ?? []
		).find((h) => h.offeredBy === 'peer' && h.paymentHash.equals(theirs.hash));
		expect(peerHtlc, "the peer's HTLC").to.not.equal(undefined);
		plant(r.p.stores[A], r.p.id, {
			kind: 'conversion-lock',
			digest: r.digest,
			event: { kind: 'reconcile', terms: termsOf(r) }
		});
		await r.p.restart(A);
		r.p.managers[A].restoreFinalOpeningBroadcasts();
		await settleLong(r.p);
		const known = (
			r.p.managers[A] as unknown as { _knownPreimages: Map<string, Buffer> }
		)._knownPreimages;
		const fulfilled: bigint[] = [];
		r.p.managers[A].on('htlc:fulfilled', (cid: Buffer, id: bigint) => {
			if (cid.equals(r.p.channelId)) fulfilled.push(id);
		});
		const mark = r.p.link.sent.length;
		deliverNow(r, A, [
			{
				type: MessageType.UPDATE_FULFILL_HTLC,
				payload: encodeUpdateFulfillHtlcMessage({
					channelId: r.p.channelId,
					id: peerHtlc!.id,
					paymentPreimage: theirs.preimage
				})
			}
		]);
		await settleLong(r.p);
		expect(warnings(r, A, mark), 'refused').to.deep.equal([
			CONVERSION_LOCK_TEXTS.leftChain
		]);
		expect(fulfilled, 'nothing settled').to.deep.equal([]);
		expect(known.has(theirs.hash.toString('hex')), 'nothing recorded').to.equal(
			false
		);
	});

	it('P14. a throwing record marker at the confirmation is reported and the step goes on to splice:complete (7)', async () => {
		const r = await lockRun(s, 'plain');
		const A = r.G;
		const confirm = deferred();
		r.p.hosts[A].lockConfirm = (): Promise<void> => confirm.promise;
		await lockBoth(r, A);
		expect(adopted(r, A), 'adopted').to.equal(true);
		expect(confirmedRows(r, A), 'unconfirmed').to.deep.equal([]);
		const m = r.p.managers[A] as unknown as {
			recordMarker(id: string): void;
		};
		const marker = m.recordMarker;
		m.recordMarker = function (): void {
			throw new Error('planted marker failure');
		};
		const complete: string[] = [];
		r.p.managers[A].on('splice:complete', (id: Buffer) => {
			if (id.toString('hex') === r.p.id) complete.push(r.p.id);
		});
		confirm.resolve();
		await settleLong(r.p);
		m.recordMarker = marker;
		expect(confirmedRows(r, A), 'confirmed').to.have.length(1);
		expect(
			r.p.errors[A].filter((e) => e === 'planted marker failure'),
			'reported'
		).to.deep.equal(['planted marker failure']);
		expect(complete, 'splice:complete').to.deep.equal([r.p.id]);
	});

	it("P15. a row count that throws keeps today's behaviour for the hold: the channel lists, and its cooperative close is not refused with the hold's text (6.4)", async () => {
		const p = await conversionPair(s, 'plain');
		const store = p.stores[0] as unknown as {
			finalBranchRows(id: string): number;
		};
		sinon.stub(store, 'finalBranchRows').throws(new Error('planted count'));
		const info = p.managers[0].finalOpeningInfo(p.channelId)[0];
		expect(info?.channelId.toString('hex'), 'listed').to.equal(p.id);
		expect(
			p.managers[0].initiateShutdown(p.channelId, SCRIPT).error ?? '',
			'not the hold'
		).to.not.equal(CONVERSION_LOCK_TEXTS.leftChain);
	});

	it("P16 (diff review D5). the store's own aborted flag: a plain splice candidate aborted in the splice journal is not watched at a start, the record funding is", async () => {
		// The aborted candidate is planted on side 0's journal: side 1 sends
		// its tx_signatures first, so only side 0 can still abort the
		// candidate, and a record needs no pending splice attempt, so it is
		// written on side 0 alone.
		const pair = plainTypePair(s, 0);
		const { id, devices, stores, sides } = pair;
		const wire = plainWire(stores, sides, id);
		await wire.drain();
		const out = bitcoin.payments.p2wpkh({
			pubkey: sides[0].keys.channelBasepoints.fundingPubkey
		}).output!;
		wire.splices[0].start(id, {
			localDelta: '-10500',
			feeBudget: '500',
			feerate: 253,
			locktime: 0,
			inputs: [],
			outputs: [{ value: '10000', script: out.toString('hex') }]
		});
		const tick = (): Promise<void> =>
			new Promise<void>((done) => setImmediate(done));
		for (let n = 0; n < 200; n++) {
			await tick();
			if (wire.messages.some((m) => m.type === M.TX_SIGNATURES)) break;
			const packet = wire.messages.shift();
			if (!packet) {
				await tick();
				if (!wire.messages.length) break;
				continue;
			}
			wire.sockets[1 - packet.from].queue(
				sides[packet.from].binding.nodeId,
				id,
				packet
			);
			await tick();
		}
		const next = wire.messages.findIndex((m) => m.type !== M.TX_SIGNATURES);
		expect(next, "side 1's commitment_signed").to.be.at.least(0);
		const [packet] = wire.messages.splice(next, 1);
		wire.sockets[0].queue(sides[1].binding.nodeId, id, packet);
		for (let n = 0; n < 10; n++) await tick();
		const attempt = stores[0].loadFinalSpliceAttempts(id)[0];
		expect(attempt?.candidate, "side 0's candidate").to.not.equal(undefined);
		const aborted = bitcoin.Transaction.fromHex(
			attempt!.candidate!.funding.fundingTxHex
		).getId();
		stores[0].finalSpliceSession(id, sides[0].root).abort('pin abort');
		wire.messages.splice(0);
		wire.destroy();
		const c = buildConversion(devices, id, {
			type: 'asset',
			stateNumber: 0,
			parent: openingParent(stores[0], id)
		});
		typed(stores[0]).appendFinalChannelType(id, c.inputs[0], devices[0].root);
		expect(
			finalBranchReaders(stores[0])!
				.finalFundingReferences(id)
				.find((f) => f.txid === aborted)?.aborted,
			'the store reads it aborted'
		).to.equal(true);
		const p = await conversionPair(s, 'plain', {
			existing: {
				id,
				stores,
				roots: sides.map((x) => x.root),
				nodeIds: [sides[0].binding.nodeId, sides[1].binding.nodeId]
			},
			connect: false,
			skipDepth: true
		});
		const m = p.managers[0];
		const watched = watchedTxids(m, id);
		m.restoreFinalOpeningBroadcasts();
		expect(watched, 'the record funding').to.include(c.tx.getId());
		expect(watched, 'not the aborted candidate').to.not.include(aborted);
	});

	it('P19 (diff review D5, deviation 11). a held asset record refuses the cooperative close with the hold text', async () => {
		const r = await lockRun(s, 'plain');
		await adoptBoth(r);
		const i = r.K;
		remine(r);
		expect(await lockSide(r, i)).to.equal('ok');
		expect(lockKinds(r, i).at(-1)).to.equal('reconcile');
		expect(
			r.p.managers[i].initiateShutdown(r.p.channelId, SCRIPT)
		).to.deep.include({ ok: false, error: CONVERSION_LOCK_TEXTS.leftChain });
	});

	it('P20 (diff review D5). an asset record whose conversion scope does not read reads as an asset splice reconciliation in the store', async () => {
		const r = await lockRun(s, 'plain');
		await adoptBoth(r);
		const i = r.K;
		expect(
			r.p.stores[i].loadAssetSpliceFundingInfo(r.p.id).reconciliation,
			'not held'
		).to.not.equal(true);
		plantR5(r, i);
		expect(
			r.p.stores[i].loadAssetSpliceFundingInfo(r.p.id).reconciliation,
			'fails closed'
		).to.equal(true);
	});

	it('P12. the lineage test of a channel with no row reads no record and no funding: the row count comes first (v1.1 item 4)', async () => {
		const p = await conversionPair(s, 'plain');
		const store = p.stores[0];
		const records = sinon.spy(
			store as unknown as { loadFinalChannelTypeRecords(): unknown },
			'loadFinalChannelTypeRecords'
		);
		const fundings = sinon.spy(
			store as unknown as { finalChannelFundings(): unknown },
			'finalChannelFundings'
		);
		expect(
			lineageSpend(
				p.managers[0],
				p.id,
				{ txid: 'cd'.repeat(32), outputIndex: 0 },
				'ab'.repeat(32)
			)
		).to.equal(false);
		expect(records.callCount, 'no record read').to.equal(0);
		expect(fundings.callCount, 'no funding read').to.equal(0);
	});
});
