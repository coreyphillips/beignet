/**
 * #2151 Step 4c2, 11.5: the parent's depth holds until adoption (decision
 * 1, section 4) and the candidate's watch is not the asset parent's anchor
 * (section 5). D1 to D6, on the three pairs at both roles unless a case
 * says otherwise.
 */
import { createHash } from 'crypto';
import { expect } from 'chai';
import sinon from 'sinon';
import * as bitcoin from 'bitcoinjs-lib';
import type { ChannelManager } from '../../src/lightning/channel/channel-manager';
import {
	ChainWatcher,
	computeScriptHash
} from '../../src/lightning/chain/chain-watcher';
import { decodeChannelReestablishMessage } from '../../src/lightning/message/channel-reestablish';
import { ChannelState } from '../../src/lightning/channel/types';
import { scratch } from './helpers/channel-type-pairs';
import {
	conversionPair,
	never,
	PAIR_HEIGHT
} from './helpers/conversion-managers';
import {
	candidateTxidOf,
	FUNDING_REUSED as R,
	FUNDING_TEXTS as F,
	fundingPair,
	giverSide,
	kindsOf,
	MessageType,
	startFunding,
	THREE_PAIRS
} from './helpers/conversion-funding';
import {
	candidateConfirmed,
	candidateInMempool,
	candidateOutpoint,
	candidateTx,
	closeOf,
	dropCandidate,
	dropParent,
	exitBroadcasts,
	exitOn,
	forceExit,
	hasDepth,
	listedState,
	parentOutpoint,
	plantR5,
	recordedBranch,
	releasedPair,
	report,
	SCRIPT,
	settleLong,
	spent,
	TwoExitBackend,
	watchCandidateOutput,
	type IExitPair
} from './helpers/conversion-two-exits';
import { revertRefusalOf } from './helpers/conversion-conflict';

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

/** A payment and a splice start of the pair's kind on side i, and a local cooperative close. */
async function localStarts(
	x: IExitPair,
	i: 0 | 1
): Promise<Record<string, string>> {
	const m = x.p.managers[i];
	const hash = createHash('sha256').update(Buffer.alloc(32, 8)).digest();
	return {
		payment: await refusal(() =>
			x.kind === 'plain'
				? m.addHtlc(
						x.p.channelId,
						1_000_000n,
						hash,
						PAIR_HEIGHT + 100,
						Buffer.alloc(1366)
				  )
				: m.startAssetSpliceUpdate(x.p.channelId, [
						{
							kind: 'add',
							htlc: {
								id: 0n,
								offeredBy: 'local',
								amountMsat: 1_000_000n,
								paymentHash: hash,
								cltvExpiry: PAIR_HEIGHT + 100,
								allocations: []
							}
						}
				  ] as never)
		),
		splice: await refusal(() =>
			x.kind === 'plain'
				? m.startFinalSplice(x.p.channelId, SPLICE_PLAN as never)
				: m.startAssetSplice(x.p.channelId, {
						fundingFeeratePerkw: 1000,
						minimumDepth: 3
				  } as never)
		),
		shutdown: await refusal(() => m.initiateShutdown(x.p.channelId, SCRIPT))
	};
}
const HELD_STARTS = {
	payment: R.held,
	splice: R.held,
	shutdown: F.releasedClose
};

/** Side i holds the parent's depth: the depth, the listing it had before the broadcast, and the quiet refusals. */
async function expectHeld(
	x: IExitPair,
	i: 0 | 1,
	listed: ChannelState | undefined,
	when: string
): Promise<void> {
	expect(hasDepth(x, i), when + ': the depth ' + i).to.equal(true);
	expect(listedState(x, i), when + ': listed ' + i).to.equal(listed);
	expect(await localStarts(x, i), when + ': refusals ' + i).to.deep.equal(
		HELD_STARTS
	);
}

describe('Asset conversion released depth (#2151 Step 4c2, 11.5)', function () {
	this.timeout(180000);
	const s = scratch('conversion-released-depth-');
	after(() => s.release());
	afterEach(() => sinon.restore());

	/** The pair's listing right after the release, before any candidate report. */
	const listedAtRelease = (x: IExitPair): (ChannelState | undefined)[] => {
		const out = [listedState(x, 0), listedState(x, 1)];
		for (const v of out)
			expect(v, 'ready at release').to.not.equal(
				ChannelState.AWAITING_FUNDING_CONFIRMED
			);
		return out;
	};

	for (const pair of THREE_PAIRS)
		it(`D1 (${pair.label}). the candidate in the mempool on a parent at depth, then confirmed, then the parent's depth forgotten: the depth is held, the listing is ready, a payment and a splice start get the quiet text and initiateShutdown T.releasedClose (rounds counts update_fee rounds, so no pair here has a splice attempt: DRS6 takes the localLock arm)`, async () => {
			const x = await releasedPair(s, pair.kind, pair.options);
			const listed = listedAtRelease(x);
			for (const i of [x.G, x.K]) {
				candidateInMempool(x, i);
				await settleLong(x.p);
				await expectHeld(x, i, listed[i], 'in the mempool');
				candidateConfirmed(x, i);
				await settleLong(x.p);
				await expectHeld(x, i, listed[i], 'confirmed');
				x.p.managers[i].forgetFinalFundingConfirmation(x.p.channelId, x.parent);
				await settleLong(x.p);
				await expectHeld(x, i, listed[i], 'the parent forgotten');
			}
		});

	it('DRS6 (plain at rounds 0). the hold reaches the localLock arm of updateFinalDepth: a parent whose last splice attempt keeps its localLock (4.2, S7, diff review S6)', async () => {
		const x = await releasedPair(s, 'plain');
		const i = x.G;
		candidateInMempool(x, i);
		const m = x.p.managers[i] as unknown as {
			updateFinalDepth(id: string): void;
		};
		expect(hasDepth(x, i), 'held').to.equal(true);
		// An adopted plain splice is the parent and keeps its localLock
		// (final-splice-session.ts); its depth is gone here.
		sinon
			.stub(x.p.stores[i], 'loadFinalSpliceAttempts')
			.returns([
				{ adopted: x.parent, localLock: x.parent, messages: [] }
			] as never);
		m.updateFinalDepth(x.p.id);
		expect(hasDepth(x, i), 'held on the localLock arm').to.equal(true);
	});

	it('DR35 (asset). on the asset-spliced branch of updateFinalDepth the hold keeps assetSpliceSpendable on (4.2, diff review N1)', async () => {
		const x = await releasedPair(s, 'asset');
		const i = x.G;
		candidateInMempool(x, i);
		const m = x.p.managers[i] as unknown as {
			assetSpliceConfirmation?: { hasChannel(id: string): boolean };
			finalTransport: {
				assetSpliceSpendable(id: string, ready: boolean): void;
			};
			updateFinalDepth(id: string): void;
		};
		const store = x.p.stores[i];
		expect(store.canSpliceDualFundedAssets, 'an asset splice wallet').to.equal(
			true
		);
		if (m.assetSpliceConfirmation)
			sinon.stub(m.assetSpliceConfirmation, 'hasChannel').returns(true);
		else m.assetSpliceConfirmation = { hasChannel: (): boolean => true };
		// An adopted asset splice is the live funding, not at depth here.
		sinon
			.stub(store, 'loadAssetSpliceFundingInfo')
			.returns({ active: { candidate: {} } } as never);
		const spendable = sinon.stub(m.finalTransport, 'assetSpliceSpendable');
		m.updateFinalDepth(x.p.id);
		expect(spendable.lastCall?.args).to.deep.equal([x.p.id, true]);
	});

	for (const pair of THREE_PAIRS)
		it(`D2 (${pair.label}). after a restart of each side, once the watches report, the depth is held as before`, async () => {
			const x = await releasedPair(s, pair.kind, pair.options);
			const listed = listedAtRelease(x);
			for (const i of [x.G, x.K]) candidateInMempool(x, i);
			for (const i of [x.G, x.K]) {
				x.p.crash(i);
				const m = x.p.managers[i];
				m.restoreFinalOpeningBroadcasts();
				if (x.kind === 'asset')
					m.observeAssetOpeningAnchor(x.p.id, true, undefined, PAIR_HEIGHT);
				await x.p.reconnect();
				// The watches: the parent spent in the mempool, the candidate there.
				candidateInMempool(x, i);
				await settleLong(x.p);
				await expectHeld(x, i, listed[i], 'after the restart');
			}
		});

	for (const pair of THREE_PAIRS)
		it(`D3 (${pair.label}). the candidate's output spent by a commitment ends the held depth, and the close stays through a later updateFinalDepth`, async () => {
			const x = await releasedPair(s, pair.kind, pair.options);
			const tx = bitcoin.Transaction.fromBuffer(exitOn(x, x.G, x.cand));
			for (const i of [x.G, x.K]) {
				candidateConfirmed(x, i);
				await settleLong(x.p);
				expect(hasDepth(x, i), 'held ' + i).to.equal(true);
				dropCandidate(x, i);
				spent(x, i, tx, PAIR_HEIGHT + 2, candidateOutpoint(x));
				await settleLong(x.p);
				expect(hasDepth(x, i), 'ended ' + i).to.equal(false);
				x.p.managers[i].forgetFinalFundingConfirmation(
					x.p.channelId,
					'ab'.repeat(32)
				);
				expect(closeOf(x.p.managers[i], x.p.id)?.txid, 'close ' + i).to.equal(
					tx.getId()
				);
				expect(hasDepth(x, i)).to.equal(false);
			}
		});

	for (const pair of THREE_PAIRS)
		it(`DR34 (${pair.label}). a confirmed candidate, then a stale mempool close of the peer's parent commitment: the next depth update holds the depth (4.2, the Invariant, diff review N1)`, async () => {
			const x = await releasedPair(s, pair.kind, pair.options);
			const i = x.G;
			candidateConfirmed(x, i);
			expect(hasDepth(x, i), 'held before').to.equal(true);
			const peer = bitcoin.Transaction.fromBuffer(exitOn(x, x.K, x.parent));
			spent(x, i, peer, 0, parentOutpoint(x));
			expect(
				closeOf(x.p.managers[i], x.p.id)?.txid,
				'the stale close'
			).to.equal(peer.getId());
			// Any later depth update, here the parent's watch reporting it gone.
			report(x, i, x.parent, undefined);
			expect(hasDepth(x, i), 'held after').to.equal(true);
		});

	for (const pair of THREE_PAIRS)
		it(`D3b (${pair.label}). our parent exit, the peer's parent commitment confirmed, then a stale candidate report in the mempool: the close stays, the depth stays off, the parent exit stays recorded and nothing is broadcast (S1, V2-S6)`, async () => {
			const x = await releasedPair(s, pair.kind, pair.options);
			for (const i of [x.G, x.K]) {
				report(x, i, x.parent, PAIR_HEIGHT - 10);
				expect(forceExit(x, i)).to.deep.equal({ ok: true, branch: 'parent' });
			}
			for (const i of [x.G, x.K]) {
				const peer = bitcoin.Transaction.fromBuffer(
					exitOn(x, (1 - i) as 0 | 1, x.parent)
				);
				dropParent(x, i);
				spent(x, i, peer, PAIR_HEIGHT + 1, parentOutpoint(x));
				const mark = x.p.broadcasts[i].length;
				report(x, i, x.cand, 0, true);
				await settleLong(x.p);
				expect(closeOf(x.p.managers[i], x.p.id)?.txid, 'close ' + i).to.equal(
					peer.getId()
				);
				expect(hasDepth(x, i), 'depth ' + i).to.equal(false);
				expect(recordedBranch(x, i)).to.equal('parent');
				expect(x.p.broadcasts[i].length, 'nothing broadcast').to.equal(mark);
			}
		});

	describe('D3c. the reorg residual (4.4b, V2-N4)', () => {
		// Since #2151 Step 6c2 (v1.1 item 2, v1.4 item 10) the candidate's
		// report at a height clears a confirmed close of the parent too: a
		// reorganisation put the candidate where the close was. The listing
		// is the parent's again and the revert refusal is no longer the
		// close's.
		for (const pair of THREE_PAIRS)
			it(`D3c (${pair.label}${
				pair.kind === 'plain' ? ', pin' : ''
			}). a confirmed parent close, then a candidate report at a height: the close is cleared`, async () => {
				const x = await releasedPair(s, pair.kind, pair.options);
				for (const i of [x.G, x.K]) {
					const peer = bitcoin.Transaction.fromBuffer(
						exitOn(x, (1 - i) as 0 | 1, x.parent)
					);
					dropParent(x, i);
					spent(x, i, peer, PAIR_HEIGHT + 1, parentOutpoint(x));
					expect(
						closeOf(x.p.managers[i], x.p.id)?.txid,
						'fixture: close ' + i
					).to.equal(peer.getId());
					report(x, i, x.cand, PAIR_HEIGHT + 1);
					expect(closeOf(x.p.managers[i], x.p.id), 'close ' + i).to.equal(
						undefined
					);
					expect(listedState(x, i), 'listing ' + i).to.equal(
						pair.kind === 'plain'
							? ChannelState.NORMAL
							: ChannelState.CHANNEL_READY
					);
					expect(
						revertRefusalOf(x.p.managers[i], x.p.id),
						'revert refusal ' + i
					).to.not.equal('Asset conversion cannot revert a closed channel');
				}
			});

		for (const pair of THREE_PAIRS)
			it(`D3c (${pair.label}). with our parent exit asked, a confirmed parent close and a candidate report leave the close; after a restart and the watches' reports the switch and the hold run`, async () => {
				const x = await releasedPair(s, pair.kind, pair.options);
				for (const i of [x.G, x.K]) {
					report(x, i, x.parent, PAIR_HEIGHT - 10);
					expect(forceExit(x, i)).to.deep.equal({ ok: true, branch: 'parent' });
				}
				for (const i of [x.G, x.K]) {
					const peer = bitcoin.Transaction.fromBuffer(
						exitOn(x, (1 - i) as 0 | 1, x.parent)
					);
					dropParent(x, i);
					spent(x, i, peer, PAIR_HEIGHT + 1, parentOutpoint(x));
					report(x, i, x.cand, PAIR_HEIGHT + 1);
					expect(recordedBranch(x, i), 'until a restart ' + i).to.equal(
						'parent'
					);
				}
				for (const i of [x.G, x.K]) {
					x.p.crash(i);
					const m = x.p.managers[i];
					m.restoreFinalOpeningBroadcasts();
					if (x.kind === 'asset')
						m.observeAssetOpeningAnchor(x.p.id, true, undefined, PAIR_HEIGHT);
					const mark = x.p.broadcasts[i].length;
					// The parent's spend scan reads the candidate as its successor.
					spent(x, i, candidateTx(x), PAIR_HEIGHT + 1, parentOutpoint(x));
					candidateConfirmed(x, i);
					await settleLong(x.p);
					expect(exitBroadcasts(x, i, mark), 'the switch ' + i).to.include(
						'candidate'
					);
					expect(recordedBranch(x, i)).to.equal('candidate');
					expect(hasDepth(x, i), 'the hold ' + i).to.equal(true);
				}
			});
	});

	describe('D4. finalSpliceParent (4.1)', () => {
		const parentOf = (
			m: ChannelManager,
			id: string,
			txid: string
		): { txid: string; index: number } | undefined => {
			const ref = m.finalSpliceParent(id, txid);
			return ref
				? {
						txid: bitcoin.Transaction.fromHex(ref.fundingTxHex).getId(),
						index: ref.fundingOutputIndex
				  }
				: undefined;
		};

		it('DR37 and DR38 (plain at rounds 0). nothing when the shared input, or the terms parent, is not the live funding (4.1, diff review N1)', async () => {
			const x = await releasedPair(s, 'plain');
			const m = x.p.managers[x.G];
			const conversion = (
				m as unknown as {
					assetConversion: {
						releasedExit(id: string): Record<string, unknown>;
					};
				}
			).assetConversion;
			const real = conversion.releasedExit(x.p.id);
			expect(real.parentOutpoint).to.equal(x.parent + ':' + x.parentIndex);
			expect(real.sharedOutpoint).to.equal(real.parentOutpoint);
			expect(parentOf(m, x.p.id, x.cand), 'honest').to.deep.equal({
				txid: x.parent,
				index: x.parentIndex
			});
			const other = 'ee'.repeat(32) + ':0';
			const view = sinon
				.stub(conversion, 'releasedExit')
				.returns({ ...real, sharedOutpoint: other });
			expect(
				parentOf(m, x.p.id, x.cand),
				'the shared input spends another output (DR37)'
			).to.equal(undefined);
			view.returns({ ...real, parentOutpoint: other, sharedOutpoint: other });
			expect(
				parentOf(m, x.p.id, x.cand),
				'the terms parent is not the live funding (DR38)'
			).to.equal(undefined);
		});

		for (const pair of [THREE_PAIRS[0], THREE_PAIRS[2]])
			it(`D4 (${pair.label}). the released candidate's txid gives the parent's reference, the outpoint its shared input spends; an unreadable entry, a dropped and an unreleased candidate give nothing`, async () => {
				const x = await releasedPair(s, pair.kind, pair.options);
				const shared = candidateTx(x).ins.find(
					(input) =>
						Buffer.from(input.hash).reverse().toString('hex') === x.parent &&
						input.index === x.parentIndex
				);
				expect(shared, 'the shared input').to.not.equal(undefined);
				for (const i of [x.G, x.K])
					expect(
						parentOf(x.p.managers[i], x.p.id, x.cand),
						'side ' + i
					).to.deep.equal({ txid: x.parent, index: x.parentIndex });
				plantR5(x, x.G);
				x.p.crash(x.G);
				expect(
					parentOf(x.p.managers[x.G], x.p.id, x.cand),
					'unreadable'
				).to.equal(undefined);
				// A dropped candidate: the giver declines its funding.
				const dropped = await fundingPair(s, pair.kind, {
					...pair.options,
					fundingSigner: 'decline'
				});
				const DG = giverSide(dropped);
				await startFunding(dropped, 0);
				expect(kindsOf(dropped, DG)).to.include('conversion-dropped');
				const dc = candidateTxidOf(dropped.stores[DG], dropped.id);
				expect(
					parentOf(dropped.managers[DG], dropped.id, dc),
					'dropped'
				).to.equal(undefined);
				// An unreleased candidate: the funding is never answered.
				const held = await fundingPair(s, pair.kind, {
					...pair.options,
					fundingSigner: (): unknown => never()
				});
				const HG = giverSide(held);
				await startFunding(held, 0);
				expect(kindsOf(held, HG)).to.not.include('conversion-released');
				const hc = candidateTxidOf(held.stores[HG], held.id);
				for (const i of [0, 1] as const)
					expect(
						parentOf(held.managers[i], held.id, hc),
						'unreleased'
					).to.equal(undefined);
			});
	});

	// #2151 Step 5a (4.6, v2.1 item 4): TLV 5 names the candidate only once
	// our lock event is written; a mempool candidate has none, so the
	// reestablish still names the parent. The later states are pinned in
	// asset-conversion-lock-reestablish.test.ts (E1).
	for (const pair of THREE_PAIRS)
		it(`D5 (${pair.label}). my_current_funding_locked on a reestablish after the broadcast and before our lock equals the one before it`, async () => {
			const x = await releasedPair(s, pair.kind, pair.options);
			const locked = async (): Promise<(string | undefined)[]> => {
				x.p.disconnect();
				await x.p.settle();
				const mark = x.p.link.sent.length;
				await x.p.reconnect();
				await settleLong(x.p);
				return [0, 1].map((i) => {
					const m = x.p.link.sent
						.slice(mark)
						.filter(
							(w) => w.from === i && w.type === MessageType.CHANNEL_REESTABLISH
						)
						.at(0);
					if (!m) return 'none';
					return decodeChannelReestablishMessage(m.payload, {
						finalTaproot: true
					}).myCurrentFundingLocked?.txid.toString('hex');
				});
			};
			const before = await locked();
			expect(before, 'before').to.deep.equal([
				Buffer.from(x.parent, 'hex').reverse().toString('hex'),
				Buffer.from(x.parent, 'hex').reverse().toString('hex')
			]);
			// The watches run before the reconnect: the candidate in the mempool.
			x.p.disconnect();
			await x.p.settle();
			for (const i of [x.G, x.K]) candidateInMempool(x, i);
			const mark = x.p.link.sent.length;
			x.p.link.connected = true;
			x.p.managers.forEach((m, i) =>
				m.handlePeerReconnected(x.p.nodeIds[1 - i])
			);
			await settleLong(x.p);
			const after = [0, 1].map((i) => {
				const w = x.p.link.sent
					.slice(mark)
					.filter(
						(v) => v.from === i && v.type === MessageType.CHANNEL_REESTABLISH
					)
					.at(0);
				return w
					? decodeChannelReestablishMessage(w.payload, {
							finalTaproot: true
					  }).myCurrentFundingLocked?.txid.toString('hex')
					: 'none';
			});
			expect(after, 'after the broadcast').to.deep.equal(before);
		});

	describe('D6. the candidate watch is not the anchor (section 5)', () => {
		const hostCalls = (
			x: { p: { dualFunding: unknown[] } },
			i: 0 | 1
		): string[] => {
			const calls: string[] = [];
			const host = x.p.dualFunding[i] as {
				confirmFunding(c: { channelId: string }, proof: Buffer): Promise<void>;
				retractFunding(c: { channelId: string }): Promise<void>;
			};
			const confirm = host.confirmFunding.bind(host);
			const retract = host.retractFunding.bind(host);
			sinon
				.stub(host, 'confirmFunding')
				.callsFake((c: { channelId: string }, proof: Buffer): Promise<void> => {
					calls.push('confirm ' + c.channelId + ' ' + proof.toString('hex'));
					return confirm(c, proof);
				});
			sinon
				.stub(host, 'retractFunding')
				.callsFake((c: { channelId: string }): Promise<void> => {
					calls.push('retract ' + c.channelId);
					return retract(c);
				});
			return calls;
		};
		const collateralOf = (m: ChannelManager, id: string): string =>
			JSON.stringify(
				(
					m as unknown as { assetCollateral: Map<string, unknown> }
				).assetCollateral.get(id)
			);

		it('D6 (asset). a chain watcher over the real manager watching the candidate, in the mempool and confirmed, sends no retractFunding or confirmFunding to the host and keeps the opening collateral', async () => {
			const x = await releasedPair(s, 'asset');
			for (const i of [x.G, x.K]) {
				const m = x.p.managers[i];
				const calls = hostCalls(x, i);
				const collateral = collateralOf(m, x.p.id);
				for (const height of [0, PAIR_HEIGHT + 1]) {
					const w = await watchCandidateOutput(x, i, height);
					try {
						await settleLong(x.p);
						expect(calls, 'host calls at ' + height).to.deep.equal([]);
						expect(collateralOf(m, x.p.id), 'collateral at ' + height).to.equal(
							collateral
						);
					} finally {
						w.stop();
					}
				}
				sinon.restore();
			}
		});

		it("D6 (asset, pin). an asset channel with no conversion keeps its anchor's host calls", async () => {
			const p = await conversionPair(s, 'asset');
			const m = p.managers[0];
			m.restoreFinalOpeningBroadcasts();
			const calls = hostCalls({ p }, 0);
			const opening = p.stores[0].loadFinalDaemonOpening(p.id)!;
			const proof = opening.session.assetEvidence!.fundingProofs;
			m.observeAssetOpeningAnchor(p.id, true, undefined, PAIR_HEIGHT);
			await settleLong(p);
			m.observeAssetOpeningAnchor(p.id, false, undefined, undefined);
			await settleLong(p);
			expect(calls).to.deep.equal([
				'confirm ' + p.id + ' ' + proof,
				'retract ' + p.id
			]);
		});

		it('D6 (asset, pin, DRS3). before release, a chain watcher over the real manager watching the opening funding at depth confirms it to the host once (section 5, diff review S5)', async () => {
			const p = await conversionPair(s, 'asset');
			const m = p.managers[0];
			m.restoreFinalOpeningBroadcasts();
			const calls = hostCalls({ p }, 0);
			const opening = p.stores[0].loadFinalDaemonOpening(p.id)!;
			const proof = opening.session.assetEvidence!.fundingProofs;
			const funding = bitcoin.Transaction.fromHex(
				opening.candidate.fundingTxHex
			);
			const index = opening.candidate.fundingOutputIndex;
			const out = funding.outs[index];
			const backend = new TwoExitBackend();
			const watcher = new ChainWatcher({
				backend,
				channelManager: m,
				missingDebounceMs: 0
			} as never);
			watcher.on('error', () => undefined);
			await watcher.start();
			const sh = computeScriptHash(Buffer.from(out.script));
			backend.setTransaction(funding);
			backend.setHistory(sh, [{ txid: funding.getId(), height: PAIR_HEIGHT }]);
			backend.coins.set(sh, [
				{
					txid: funding.getId(),
					outputIndex: index,
					valueSat: out.value,
					height: PAIR_HEIGHT
				}
			]);
			backend.newBlock(PAIR_HEIGHT + 6);
			try {
				await watcher.watchFinalFundingOutput(
					p.channelId,
					funding.getId(),
					index,
					1,
					Buffer.from(out.script),
					out.value
				);
				for (let n = 0; n < 20; n++)
					await new Promise((done) => setImmediate(done));
				await settleLong(p);
				expect(calls).to.deep.equal(['confirm ' + p.id + ' ' + proof]);
			} finally {
				watcher.stop();
			}
		});
	});
});
